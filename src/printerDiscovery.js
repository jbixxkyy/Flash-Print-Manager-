import dgram from "node:dgram";
import os from "node:os";

const MULTICAST_ADDRESS = "225.0.0.9";
const MODERN_PROTOCOL_SIZE = 276;
const LEGACY_PROTOCOL_SIZE = 140;
const DISCOVERY_PORTS = [8899, 19000, 48899];

function calculateBroadcastAddress(address, netmask) {
  const ipParts = String(address || "").split(".").map(Number);
  const maskParts = String(netmask || "").split(".").map(Number);
  if (ipParts.length !== 4 || maskParts.length !== 4 || [...ipParts, ...maskParts].some(Number.isNaN)) {
    return null;
  }
  const broadcast = ipParts.map((part, index) => (part | (~maskParts[index] & 255)));
  return broadcast.join(".");
}

function getBroadcastAddresses() {
  const interfaces = os.networkInterfaces();
  const broadcasts = new Set(["255.255.255.255"]);

  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      if (!entry || entry.family !== "IPv4" || entry.internal || !entry.address || !entry.netmask) {
        continue;
      }
      const broadcast = calculateBroadcastAddress(entry.address, entry.netmask);
      if (broadcast) {
        broadcasts.add(broadcast);
      }
    }
  }

  return [...broadcasts];
}

function mapStatusCode(code) {
  switch (Number(code)) {
    case 0: return "ready";
    case 1: return "busy";
    case 2: return "error";
    default: return "unknown";
  }
}

function detectModernModel(name, productType) {
  const upperName = String(name || "").toUpperCase();

  if (upperName === "AD5X") {
    return "AD5X";
  }
  if (Number(productType) === 0x5A02) {
    return upperName.includes("PRO") ? "Adventurer5MPro" : "Adventurer5M";
  }
  if (upperName.includes("ADVENTURER 5M") || upperName.includes("AD5M")) {
    return upperName.includes("PRO") ? "Adventurer5MPro" : "Adventurer5M";
  }
  return "Unknown";
}

function detectLegacyModel(name, productId) {
  const upperName = String(name || "").toUpperCase();

  if (
    upperName.includes("ADVENTURER 4")
    || upperName.includes("ADVENTURER4")
    || upperName.includes("AD4")
    || Number(productId) === 0x0016
    || Number(productId) === 0x001E
  ) {
    return "Adventurer4";
  }
  if (
    upperName.includes("ADVENTURER 3")
    || upperName.includes("ADVENTURER3")
    || upperName.includes("AD3")
    || Number(productId) === 0x0008
  ) {
    return "Adventurer3";
  }
  return "Unknown";
}

function parseModernProtocol(buffer, ipAddress) {
  const name = buffer.subarray(0, 0x84).toString("utf8").split("\x00", 1)[0];
  const commandPort = buffer.readUInt16BE(0x84);
  const vendorId = buffer.readUInt16BE(0x86);
  const productId = buffer.readUInt16BE(0x88);
  const statusCode = buffer.readUInt16BE(0x8A);
  const productType = buffer.readUInt16BE(0x8C);
  const eventPort = buffer.readUInt16BE(0x8E);
  const serialNumber = buffer.subarray(0x92, 0x92 + 128).toString("utf8").split("\x00", 1)[0];

  return {
    protocol: "modern",
    model: detectModernModel(name, productType),
    name,
    ip: ipAddress,
    commandPort,
    serialNumber,
    eventPort,
    vendorId,
    productId,
    productType,
    statusCode,
    status: mapStatusCode(statusCode),
  };
}

function parseLegacyProtocol(buffer, ipAddress) {
  const name = buffer.subarray(0, 0x80).toString("utf8").split("\x00", 1)[0];
  const commandPort = buffer.readUInt16BE(0x84);
  const vendorId = buffer.readUInt16BE(0x86);
  const productId = buffer.readUInt16BE(0x88);
  const statusCode = buffer.readUInt16BE(0x8A);

  return {
    protocol: "legacy",
    model: detectLegacyModel(name, productId),
    name,
    ip: ipAddress,
    commandPort,
    serialNumber: "",
    vendorId,
    productId,
    statusCode,
    status: mapStatusCode(statusCode),
  };
}

function parseDiscoveryResponse(message, ipAddress) {
  if (!message || !message.length) {
    return null;
  }
  if (message.length >= MODERN_PROTOCOL_SIZE) {
    return parseModernProtocol(message, ipAddress);
  }
  if (message.length >= LEGACY_PROTOCOL_SIZE) {
    return parseLegacyProtocol(message, ipAddress);
  }
  return null;
}

function sendDiscoveryPackets(socket) {
  const packet = Buffer.alloc(0);

  try {
    socket.addMembership(MULTICAST_ADDRESS);
  } catch {
    // Some systems reject multicast membership on ephemeral sockets.
  }

  for (const port of DISCOVERY_PORTS) {
    if (port === 8899 || port === 19000) {
      socket.send(packet, port, MULTICAST_ADDRESS);
    }
  }

  const broadcastAddresses = getBroadcastAddresses();
  for (const address of broadcastAddresses) {
    socket.send(packet, 48899, address);
  }

  for (const port of DISCOVERY_PORTS) {
    socket.send(packet, port, "255.255.255.255");
  }
}

export async function discoverPrinters({ timeoutMs = 3000, idleTimeoutMs = 1000 } = {}) {
  const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
  const printers = new Map();

  return new Promise((resolve, reject) => {
    let totalTimer = null;
    let idleTimer = null;
    let settled = false;

    const finish = (callback, value) => {
      if (settled) {
        return;
      }
      settled = true;
      if (totalTimer) clearTimeout(totalTimer);
      if (idleTimer) clearTimeout(idleTimer);
      socket.removeAllListeners();
      socket.close();
      callback(value);
    };

    const bumpIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => finish(resolve, [...printers.values()]), idleTimeoutMs);
    };

    socket.on("error", (error) => finish(reject, error));

    socket.on("message", (message, remote) => {
      const printer = parseDiscoveryResponse(message, remote.address);
      if (!printer) {
        return;
      }

      const key = `${printer.ip}:${printer.commandPort}`;
      const current = printers.get(key);
      if (!current || printer.protocol === "modern") {
        printers.set(key, printer);
      }
      bumpIdleTimer();
    });

    socket.bind(0, "0.0.0.0", () => {
      try {
        socket.setBroadcast(true);
        sendDiscoveryPackets(socket);
        totalTimer = setTimeout(() => finish(resolve, [...printers.values()]), timeoutMs);
        bumpIdleTimer();
      } catch (error) {
        finish(reject, error);
      }
    });
  });
}
