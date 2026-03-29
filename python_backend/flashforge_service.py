#!/usr/bin/env python3

import json
import logging
import os
import shutil
import sys
import tempfile
import asyncio
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path

import aiohttp
from aiohttp import web

PROJECT_ROOT = Path(__file__).resolve().parents[1]
FLASHFORGE_PACKAGE_ROOT = PROJECT_ROOT / "flashforge_python_api-1.2.1"
if str(FLASHFORGE_PACKAGE_ROOT) not in sys.path:
    sys.path.insert(0, str(FLASHFORGE_PACKAGE_ROOT))

from flashforge import FlashForgeClient  # noqa: E402
from flashforge.api.constants.endpoints import Endpoints  # noqa: E402
from flashforge.api.network.utils import NetworkUtils, json_from_response  # noqa: E402


logging.basicConfig(level=logging.INFO, format="[flashforge-python-backend] %(message)s")
LOG = logging.getLogger(__name__)


@dataclass
class CachedClientEntry:
    printer_key: str
    client: FlashForgeClient
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    initialized: bool = False
    control_initialized: bool = False
    last_used: float = 0.0


CLIENT_CACHE: dict[str, CachedClientEntry] = {}
CLIENT_CACHE_LOCK = asyncio.Lock()


def json_error(message: str, status: int = 500) -> web.Response:
    return web.json_response({"error": message}, status=status)


def model_to_json(model):
    if model is None:
        return None
    if hasattr(model, "model_dump"):
        return model.model_dump(mode="json", by_alias=True)
    return model


def to_float(value, fallback: float = 0.0) -> float:
    try:
        return float(value)
    except Exception:
        return fallback


def to_int(value, fallback: int = 0) -> int:
    try:
        return int(float(value))
    except Exception:
        return fallback


def get_printer_payload(data: dict) -> dict:
    printer = data.get("printer")
    if not isinstance(printer, dict):
        raise web.HTTPBadRequest(text=json.dumps({"error": "printer payload is required"}), content_type="application/json")
    ip = str(printer.get("ip") or "").strip()
    serial_number = str(printer.get("serialNumber") or "").strip()
    check_code = str(printer.get("checkCode") or "").strip()
    if not ip or not serial_number or not check_code:
        raise web.HTTPBadRequest(
            text=json.dumps({"error": "printer.ip, printer.serialNumber, and printer.checkCode are required"}),
            content_type="application/json",
        )
    return {
        "ip": ip,
        "serialNumber": serial_number,
        "checkCode": check_code,
    }


def normalize_file_name(file_name: str) -> str:
    return Path(str(file_name or "")).name


def printer_cache_key(printer: dict) -> str:
    return f'{printer["ip"]}|{printer["serialNumber"]}|{printer["checkCode"]}'


async def get_cached_entry(printer: dict) -> CachedClientEntry:
    key = printer_cache_key(printer)
    async with CLIENT_CACHE_LOCK:
        entry = CLIENT_CACHE.get(key)
        if entry:
            return entry

        client = FlashForgeClient(printer["ip"], printer["serialNumber"], printer["checkCode"])
        entry = CachedClientEntry(printer_key=key, client=client)
        CLIENT_CACHE[key] = entry
        return entry


async def dispose_cached_entry(entry: CachedClientEntry) -> None:
    try:
        await entry.client.dispose()
    except Exception as exc:
        LOG.info("client dispose failed for %s: %s", entry.printer_key, exc)


async def cleanup_clients(_app: web.Application) -> None:
    async with CLIENT_CACHE_LOCK:
        entries = list(CLIENT_CACHE.values())
        CLIENT_CACHE.clear()

    for entry in entries:
        await dispose_cached_entry(entry)


@asynccontextmanager
async def open_client(printer: dict, *, init_control: bool = False):
    entry = await get_cached_entry(printer)

    async with entry.lock:
        try:
            if not entry.initialized:
                await entry.client._ensure_http_session()
                entry.initialized = await entry.client.initialize()
                if not entry.initialized:
                    raise RuntimeError(f"failed to initialize printer client for {entry.printer_key}")

            if init_control and not entry.control_initialized:
                try:
                    entry.control_initialized = await entry.client.init_control()
                except Exception as exc:
                    LOG.info("init_control failed: %s", exc)
                    entry.control_initialized = False

            entry.last_used = asyncio.get_running_loop().time()
            yield entry.client
        except Exception:
            async with CLIENT_CACHE_LOCK:
                if CLIENT_CACHE.get(entry.printer_key) is entry:
                    CLIENT_CACHE.pop(entry.printer_key, None)
            await dispose_cached_entry(entry)
            raise


def serialize_temperatures(temp_info) -> dict:
    extruder = temp_info.get_extruder_temp() if temp_info else None
    bed = temp_info.get_bed_temp() if temp_info else None
    return {
        "T0": {
            "current": extruder.get_current() if extruder else 0,
            "target": extruder.get_set() if extruder else 0,
        },
        "B": {
            "current": bed.get_current() if bed else 0,
            "target": bed.get_set() if bed else 0,
        },
    }


def serialize_print_status(print_status) -> dict:
    if not print_status:
        return {"layer": [0, 0], "byte": [0, 0]}
    return {
        "layer": [to_int(print_status.layer_current), to_int(print_status.layer_total)],
        "byte": [to_int(print_status.sd_current), to_int(print_status.sd_total)],
    }


def serialize_location(location) -> dict:
    if not location:
        return {"x": 0, "y": 0, "z": 0, "a": 0, "b": 0}
    return {
        "x": to_float(location.x),
        "y": to_float(location.y),
        "z": to_float(location.z),
        "a": 0,
        "b": 0,
    }


def serialize_endstop_status(endstop_status) -> dict:
    endstop = getattr(endstop_status, "endstop", None)
    return {
        "end_stop": {
            "x_max": to_int(getattr(endstop, "x_max", 0)),
            "y_max": to_int(getattr(endstop, "y_max", 0)),
            "z_min": to_int(getattr(endstop, "z_min", 0)),
        },
        "machine_status": getattr(getattr(endstop_status, "machine_status", None), "value", "UNKNOWN"),
        "move_mode": getattr(getattr(endstop_status, "move_mode", None), "value", "UNKNOWN"),
        "led": bool(getattr(endstop_status, "led_enabled", False)),
        "current_file": getattr(endstop_status, "current_file", None),
    }


def build_dashboard_files(files, recent_files_body, detail, current_file):
    recent_entries = []
    detailed_entries = recent_files_body.get("gcodeListDetail") or []
    if detailed_entries:
        recent_entries = [
            {
                "name": normalize_file_name(entry.get("gcodeFileName") or entry.get("fileName") or entry.get("name")),
                "recent_detail": entry,
            }
            for entry in detailed_entries
            if isinstance(entry, dict)
        ]
    else:
        recent_entries = [
            {
                "name": normalize_file_name(entry),
                "recent_detail": None,
            }
            for entry in (recent_files_body.get("gcodeList") or [])
            if isinstance(entry, str)
        ]

    merged = {}
    for name in files or []:
        normalized = normalize_file_name(name)
        if normalized:
            merged[normalized] = {"name": normalized, "recent_detail": None}

    for entry in recent_entries:
        name = entry.get("name")
        if name:
            existing = merged.get(name) or {"name": name}
            existing["recent_detail"] = entry.get("recent_detail")
            merged[name] = existing

    active_name = normalize_file_name(current_file)
    if active_name and active_name not in merged:
        merged[active_name] = {"name": active_name, "recent_detail": None}

    detail_progress = detail.get("printProgress")
    if isinstance(detail_progress, (int, float)):
        progress_percent = round((detail_progress * 100) if detail_progress <= 1 else detail_progress, 1)
    else:
        progress_percent = None

    result = []
    for file in merged.values():
        is_active = file["name"] == active_name
        recent_detail = file.get("recent_detail") or {}
        result.append({
            "name": file["name"],
            "is_active": is_active,
            "recent_detail": recent_detail or None,
            "duration_seconds": int(detail.get("printDuration") or 0) if is_active else None,
            "remaining_seconds": int(detail.get("estimatedTime") or 0) if is_active else None,
            "layer_current": int(detail.get("printLayer") or 0) if is_active else None,
            "layer_total": int(detail.get("targetPrintLayer") or 0) if is_active else None,
            "progress_percent": progress_percent if is_active else None,
        })
    return result


def infer_capabilities(client) -> dict:
    product = model_to_json(client.product_info)
    firmware_version = str(getattr(client, "firmware_version", "") or getattr(client, "firmware_ver", "") or "")
    return {
        "firmwareVersion": firmware_version or None,
        "isNewFirmware": tuple((firmware_version or "0").lstrip("Vv").split(".")[:3] + ["0", "0", "0"]) >= ("3", "1", "3"),
        "isPro": bool(getattr(client, "is_pro", False)),
        "isAd5x": bool(getattr(client, "is_ad5x", False)),
        "hasLedControl": bool(getattr(client, "led_control", False)),
        "hasFiltrationControl": bool(getattr(client, "filtration_control", False)),
        "hasChamberTemperatureControl": bool(product and product.get("chamberTempCtrlState", 0) != 0),
        "hasNozzleTemperatureControl": bool(product and product.get("nozzleTempCtrlState", 0) != 0),
        "hasPlatformTemperatureControl": bool(product and product.get("platformTempCtrlState", 0) != 0),
        "hasCameraControl": bool(getattr(client, "is_pro", False)),
        "source": {
            "detail": True,
            "product": bool(product),
        },
        "product": product,
    }


async def health(_request: web.Request) -> web.Response:
    return web.json_response({"ok": True})


async def run_request(request: web.Request) -> web.Response:
    data = await request.json()
    printer = get_printer_payload(data)
    printer_request = data.get("request") or {}
    request_type = str(printer_request.get("type") or "").strip()

    async with open_client(printer) as client:
        if request_type == "info":
            info = await client.get_printer_status()
            location = await client.tcp_client.get_location_info()
            payload = {
                "name": getattr(info, "name", "") or "",
                "firmware_version": getattr(info, "firmware_version", "") or "",
                "sn": printer["serialNumber"],
                "tool_count": 1,
                "model_name": getattr(info, "name", "") or "",
                "mac_addr": getattr(info, "mac_address", "") or "",
                "position": serialize_location(location),
            }
            return web.json_response(payload)

        if request_type == "status":
            status = await client.tcp_client.get_endstop_status()
            return web.json_response(serialize_endstop_status(status))

        if request_type == "temperatures":
            temps = await client.get_temperatures()
            return web.json_response(serialize_temperatures(temps))

        if request_type == "progress":
            progress = await client.tcp_client.get_print_status()
            return web.json_response(serialize_print_status(progress))

        if request_type == "headPosition":
            location = await client.tcp_client.get_location_info()
            return web.json_response(serialize_location(location))

        if request_type == "files":
            files = await client.files.get_file_list()
            return web.json_response([{"name": name} for name in files])

        if request_type == "setTemperature":
            index = to_int(printer_request.get("index"))
            temperature = to_int(printer_request.get("temperature"))
            async with open_client(printer, init_control=True) as control_client:
                if index == 1:
                    ok = await control_client.temp_control.set_bed_temp(temperature)
                else:
                    ok = await control_client.temp_control.set_extruder_temp(temperature)
            if not ok:
                return json_error("temperature command failed", status=502)
            return web.json_response({"success": True, "method": "python-sidecar"})

    return json_error(f"unsupported request type: {request_type}", status=400)


async def detail(request: web.Request) -> web.Response:
    data = await request.json()
    printer = get_printer_payload(data)
    async with open_client(printer) as client:
        response = await client.info.get_detail_response()
        if not response:
            return json_error("detail request failed", status=502)
        return web.json_response(model_to_json(response))


async def product(request: web.Request) -> web.Response:
    data = await request.json()
    printer = get_printer_payload(data)
    async with open_client(printer) as client:
        ok = await client.send_product_command()
        if not ok or not client.product_info:
            return json_error("product request failed", status=502)
        return web.json_response({
            "code": 0,
            "message": "Success",
            "product": model_to_json(client.product_info),
        })


async def recent_files(request: web.Request) -> web.Response:
    data = await request.json()
    printer = get_printer_payload(data)
    async with open_client(printer) as client:
        entries = await client.files.get_recent_file_list()
        detailed_entries = [model_to_json(entry) for entry in entries]
        file_names = [entry.get("gcodeFileName") or entry.get("fileName") or entry.get("name") for entry in detailed_entries]
        return web.json_response({
            "code": 0,
            "message": "Success",
            "gcodeList": [name for name in file_names if name],
            "gcodeListDetail": detailed_entries,
        })


async def dashboard_data(request: web.Request) -> web.Response:
    data = await request.json()
    printer = get_printer_payload(data)

    async with open_client(printer) as client:
        await client.send_product_command()
        detail_response, info, temps, endstop_status, print_status, location, files, recent_entries = await asyncio.gather(
            client.info.get_detail_response(),
            client.get_printer_status(),
            client.get_temperatures(),
            client.tcp_client.get_endstop_status(),
            client.tcp_client.get_print_status(),
            client.tcp_client.get_location_info(),
            client.files.get_file_list(),
            client.files.get_recent_file_list(),
        )

        detail_body = model_to_json(detail_response) if detail_response else None
        detail = (detail_body or {}).get("detail") or {}
        recent_detail_entries = [model_to_json(entry) for entry in recent_entries]
        recent_body = {
            "code": 0,
            "message": "Success",
            "gcodeList": [
                entry.get("gcodeFileName") or entry.get("fileName") or entry.get("name")
                for entry in recent_detail_entries
                if isinstance(entry, dict)
            ],
            "gcodeListDetail": recent_detail_entries,
        }

        return web.json_response({
            "info": {
                "name": getattr(info, "name", "") or "",
                "firmware_version": getattr(info, "firmware_version", "") or "",
                "sn": printer["serialNumber"],
                "tool_count": 1,
                "model_name": getattr(info, "name", "") or "",
                "mac_addr": getattr(info, "mac_address", "") or "",
                "position": serialize_location(location),
            },
            "status": serialize_endstop_status(endstop_status),
            "progress": serialize_print_status(print_status),
            "temperatures": serialize_temperatures(temps),
            "detail": detail_body,
            "capabilities": infer_capabilities(client),
            "files": build_dashboard_files(files, recent_body, detail, getattr(endstop_status, "current_file", None)),
        })


async def capabilities(request: web.Request) -> web.Response:
    data = await request.json()
    printer = get_printer_payload(data)
    async with open_client(printer) as client:
        await client.send_product_command()
        return web.json_response(infer_capabilities(client))


async def thumbnail(request: web.Request) -> web.Response:
    data = await request.json()
    printer = get_printer_payload(data)
    file_name = str(data.get("fileName") or "").strip()
    if not file_name:
        return json_error("fileName is required", status=400)
    async with open_client(printer) as client:
        image = await client.files.get_gcode_thumbnail(file_name)
        if not image:
            return json_error(f"thumbnail unavailable for {file_name}", status=404)
        content_type = "application/octet-stream"
        if image[:4] == b"\x89PNG":
            content_type = "image/png"
        elif image[:2] == b"BM":
            content_type = "image/bmp"
        return web.Response(body=image, content_type=content_type)


async def delete_file_via_http(client: FlashForgeClient, printer: dict, file_name: str) -> bool:
    payload = {
        "serialNumber": printer["serialNumber"],
        "checkCode": printer["checkCode"],
        "action": "del",
        "fileName": file_name,
    }
    session = await client.get_http_session()
    async with session.post(
        f'http://{printer["ip"]}:8898/control',
        json=payload,
        headers={"Content-Type": "application/json"},
    ) as response:
        if response.status != 200:
            return False
        data = await response.json(content_type=None)
        return data.get("code") == 0


async def try_tcp_delete(client: FlashForgeClient, file_name: str) -> None:
    normalized = normalize_file_name(file_name)
    commands = [
        f"~M30 0:/user/{normalized}",
        f"~M30 /data/{normalized}",
        f"~M30 {normalized}",
    ]
    for command in commands:
        try:
            await client.tcp_client.send_command_async(command)
        except Exception:
            continue


async def start_file(request: web.Request) -> web.Response:
    data = await request.json()
    printer = get_printer_payload(data)
    file_name = str(data.get("fileName") or "").strip()
    leveling_before_print = bool(data.get("levelingBeforePrint", False))
    if not file_name:
        return json_error("fileName is required", status=400)
    async with open_client(printer) as client:
        ok = await client.job_control.print_local_file(file_name, leveling_before_print)
        if not ok:
            return json_error(f"printer did not start {file_name}", status=502)
        return web.json_response({"success": True, "method": "python-sidecar"})


async def delete_file(request: web.Request) -> web.Response:
    data = await request.json()
    printer = get_printer_payload(data)
    file_name = normalize_file_name(str(data.get("fileName") or "").strip())
    if not file_name:
      return json_error("fileName is required", status=400)

    async with open_client(printer) as client:
        deleted = await delete_file_via_http(client, printer, file_name)
        if not deleted:
            return json_error(f"printer did not delete {file_name}", status=502)

        await asyncio.sleep(0.7)
        files = await client.files.get_file_list()
        still_exists = file_name in [normalize_file_name(name) for name in files]
        if still_exists:
            await try_tcp_delete(client, file_name)
            await asyncio.sleep(0.7)
            files = await client.files.get_file_list()
            still_exists = file_name in [normalize_file_name(name) for name in files]
            if still_exists:
                return json_error(f"printer acknowledged delete but kept file: {file_name}", status=502)

        return web.json_response({"success": True, "method": "python-sidecar"})


async def upload_file(request: web.Request) -> web.Response:
    reader = await request.multipart()
    printer = None
    file_name = ""
    print_now = False
    leveling_before_print = False
    temp_path = None
    temp_dir = None

    try:
        async for part in reader:
            if part.name == "printer":
                raw_printer = json.loads(await part.text())
                if isinstance(raw_printer, dict) and "printer" in raw_printer:
                    printer = get_printer_payload(raw_printer)
                elif isinstance(raw_printer, dict):
                    printer = get_printer_payload({"printer": raw_printer})
                else:
                    return json_error("printer is required", status=400)
            elif part.name == "fileName":
                file_name = (await part.text()).strip()
            elif part.name == "printNow":
                print_now = (await part.text()).strip().lower() == "true"
            elif part.name == "levelingBeforePrint":
                leveling_before_print = (await part.text()).strip().lower() == "true"
            elif part.name == "file":
                original_name = normalize_file_name(file_name or part.filename or "upload.gcode")
                temp_dir = tempfile.mkdtemp(prefix="flashforge-upload-")
                temp_path = str(Path(temp_dir) / original_name)
                with open(temp_path, "wb") as handle:
                    while True:
                        chunk = await part.read_chunk()
                        if not chunk:
                            break
                        handle.write(chunk)

        if not printer:
            return json_error("printer is required", status=400)
        if not temp_path:
            return json_error("file is required", status=400)

        async with open_client(printer) as client:
            upload_name = normalize_file_name(file_name or Path(temp_path).name)
            file_size = Path(temp_path).stat().st_size
            headers = {
                "serialNumber": client.serial_number,
                "checkCode": client.check_code,
                "fileSize": str(file_size),
                "printNow": str(print_now).lower(),
                "levelingBeforePrint": str(leveling_before_print).lower(),
                "Expect": "100-continue",
            }
            if client.job_control._is_new_firmware_version():
                headers["flowCalibration"] = "false"
                headers["useMatlStation"] = "false"
                headers["gcodeToolCnt"] = "0"
                headers["materialMappings"] = "W10="

            session = await client.get_http_session()
            with open(temp_path, "rb") as handle:
                form = aiohttp.FormData()
                form.add_field(
                    "gcodeFile",
                    handle,
                    filename=upload_name,
                    content_type="application/octet-stream",
                )
                async with session.post(
                    client.get_endpoint(Endpoints.UPLOAD_FILE),
                    data=form,
                    headers=headers,
                ) as response:
                    ok = response.status == 200 and NetworkUtils.is_ok(await json_from_response(response))
            if not ok:
                return json_error("python upload failed", status=502)
            return web.json_response({"success": True, "method": "python-sidecar"})
    finally:
        if temp_dir and os.path.exists(temp_dir):
            shutil.rmtree(temp_dir, ignore_errors=True)
        elif temp_path and os.path.exists(temp_path):
            os.unlink(temp_path)


async def action(request: web.Request) -> web.Response:
    data = await request.json()
    printer = get_printer_payload(data)
    action_name = str(data.get("action") or "").strip()

    async with open_client(printer, init_control=True) as client:
        if action_name == "pause":
            ok = await client.pause_print()
        elif action_name == "resume":
            ok = await client.resume_print()
        elif action_name == "cancel":
            ok = await client.emergency_stop()
        elif action_name == "home":
            ok = await client.home_all_axes()
        elif action_name == "clear_platform":
            ok = await client.job_control.clear_platform()
        elif action_name == "led_on":
            ok = await client.control.set_led_on()
        elif action_name == "led_off":
            ok = await client.control.set_led_off()
        elif action_name == "runout_on":
            ok = await client.control.turn_runout_sensor_on()
        elif action_name == "runout_off":
            ok = await client.control.turn_runout_sensor_off()
        elif action_name == "camera_on":
            ok = await client.control.turn_camera_on()
        elif action_name == "camera_off":
            ok = await client.control.turn_camera_off()
        elif action_name == "filtration_internal":
            ok = await client.control.set_internal_filtration_on()
        elif action_name == "filtration_external":
            ok = await client.control.set_external_filtration_on()
        elif action_name == "filtration_off":
            ok = await client.control.set_filtration_off()
        elif action_name == "tuning":
            speed = to_int(data.get("speed"), 100)
            z_offset = to_float(data.get("zOffset"), 0.0)
            chamber_fan = to_int(data.get("chamberFan"), 0)
            cooling_fan = to_int(data.get("coolingFan"), 0)
            results = [
                await client.control.set_speed_override(speed),
                await client.control.set_z_axis_override(z_offset),
                await client.control.set_chamber_fan_speed(chamber_fan),
                await client.control.set_cooling_fan_speed(cooling_fan),
            ]
            ok = all(results)
        else:
            return json_error(f"unsupported action: {action_name}", status=400)

    if not ok:
        return json_error(f"action failed: {action_name}", status=502)
    return web.json_response({"success": True, "method": "python-sidecar", "action": action_name})


def create_app() -> web.Application:
    app = web.Application(client_max_size=1024 * 1024 * 1024)
    app.on_cleanup.append(cleanup_clients)
    app.router.add_get("/health", health)
    app.router.add_post("/v1/run-request", run_request)
    app.router.add_post("/v1/detail", detail)
    app.router.add_post("/v1/dashboard-data", dashboard_data)
    app.router.add_post("/v1/product", product)
    app.router.add_post("/v1/recent-files", recent_files)
    app.router.add_post("/v1/capabilities", capabilities)
    app.router.add_post("/v1/thumbnail", thumbnail)
    app.router.add_post("/v1/start-file", start_file)
    app.router.add_post("/v1/delete-file", delete_file)
    app.router.add_post("/v1/upload-file", upload_file)
    app.router.add_post("/v1/action", action)
    return app


if __name__ == "__main__":
    host = os.environ.get("FLASHFORGE_PYTHON_BACKEND_HOST", "127.0.0.1")
    port = int(os.environ.get("FLASHFORGE_PYTHON_BACKEND_PORT", "9560"))
    web.run_app(create_app(), host=host, port=port)
