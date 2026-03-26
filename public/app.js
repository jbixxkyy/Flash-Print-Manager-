const printerId = "main";

// Print timing tracking
let printStartTime = null;
let lastProgress = 0;

async function getJson(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) {
    let message = `Request failed with ${response.status}`;
    try {
      const body = await response.json();
      message = body.message || body.error || message;
    } catch {}
    throw new Error(message);
  }
  return response.json();
}

function setText(id, value) {
  document.getElementById(id).textContent = value;
}

function setStatus(message) {
  setText("actionStatus", message);
}

async function refresh() {
  setStatus("Refreshing...");
  console.error("Starting refresh...");
  try {
    const [list, info, status, progress, temps, files] = await Promise.all([
      getJson("/api/printers"),
      getJson(`/api/printers/${printerId}/info`),
      getJson(`/api/printers/${printerId}/status`),
      getJson(`/api/printers/${printerId}/progress`),
      getJson(`/api/printers/${printerId}/temperatures`),
      getJson(`/api/printers/${printerId}/files`),
    ]);
    
    console.error("API calls completed:", { status, progress, temps });

    const printer = list.find((item) => item.name === printerId) || list[0];
    const badge = document.getElementById("statusBadge");
    badge.textContent = printer?.isOnline ? "Online" : "Offline";
    badge.className = `badge ${printer?.isOnline ? "online" : "offline"}`;

    setText("printerName", info.name || printerId);
    setText("modelName", info.modelName || "-");
    setText("firmware", info.firmwareVersion || "-");
    setText("currentFile", status.current_file || "Idle");
    setText("layerProgress", `${progress.layer?.[0] ?? 0} / ${progress.layer?.[1] ?? 0}`);
    setText("byteProgress", `${progress.byte?.[0] ?? 0} / ${progress.byte?.[1] ?? 0}`);
    setText("nozzleTemp", temps.T0 ? `${temps.T0.current} / ${temps.T0.target} C` : "-");
    setText("bedTemp", temps.B ? `${temps.B.current} / ${temps.B.target} C` : "-");

    // Update Current Job section
    updateCurrentJob(status, progress, temps, info);

    const snapshotImage = document.getElementById("snapshotImage");
    snapshotImage.src = `/api/printers/${printerId}/snapshot?t=${Date.now()}`;

    renderFiles(files);
    setStatus("Ready");
    console.error("Refresh completed successfully");
  } catch (error) {
    console.error("Refresh failed:", error);
    setStatus(error.message);
  }
}

function updateCurrentJob(status, progress, temps, info) {
  console.error("updateCurrentJob called with:", { status, progress, temps });
  
  const currentFile = status.current_file; // API uses snake_case
  const machineStatus = status.machine_status;
  const isPrinting = currentFile && currentFile !== "Idle" && machineStatus && 
                    (machineStatus.includes("BUILDING") || machineStatus.includes("PRINTING") || 
                     machineStatus.includes("PAUSED") || machineStatus.includes("RESUME"));
  const currentProgress = progress.layer?.[0] ?? 0;
  
  console.error("Current file:", currentFile, "Machine status:", machineStatus, "Is printing:", isPrinting);
  
  // Track print start time
  if (isPrinting && printStartTime === null) {
    printStartTime = Date.now();
  } else if (!isPrinting) {
    printStartTime = null;
    lastProgress = 0;
  }
  
  // Update file name
  const fileNameElement = document.getElementById("job-file-name");
  if (isPrinting) {
    const fileName = currentFile.split('/').pop() || currentFile;
    fileNameElement.textContent = fileName;
    console.error("Setting file name to:", fileName);
  } else {
    fileNameElement.textContent = "No active print";
    console.error("Setting file name to: No active print");
  }
  
  // Update status badge
  const statusBadge = document.getElementById("job-status-badge");
  let statusText = "Idle";
  let statusClass = "idle";
  
  if (isPrinting) {
    // Determine status based on machine status
    const machineStatus = status.machine_status;
    if (machineStatus?.includes("BUILDING") || machineStatus?.includes("PRINTING")) {
      statusText = "Printing";
      statusClass = "printing";
    } else if (machineStatus?.includes("PAUSED")) {
      statusText = "Paused";
      statusClass = "paused";
    } else if (machineStatus?.includes("ERROR") || machineStatus?.includes("FAILED")) {
      statusText = "Error";
      statusClass = "error";
    } else {
      statusText = "Active";
      statusClass = "printing";
    }
  }
  
  statusBadge.textContent = statusText;
  statusBadge.className = `job-status-badge ${statusClass}`;
  
  // Calculate and update progress percentage
  const layerProgress = progress.layer;
  let percentage = 0;
  if (layerProgress && layerProgress[1] > 0) {
    percentage = Math.round((layerProgress[0] / layerProgress[1]) * 100);
  }
  
  setText("job-percentage", `${percentage}%`);
  const progressBar = document.getElementById("job-progress-bar");
  progressBar.style.width = `${percentage}%`;
  
  // Update layer details
  setText("job-layer-detail", layerProgress ? `${layerProgress[0]} / ${layerProgress[1]}` : "0 / 0");
  
  // Update temperature
  const nozzleTemp = temps.T0?.current;
  setText("job-nozzle-temp", nozzleTemp ? `${nozzleTemp}°C` : "--°C");
  
  // Calculate time elapsed and remaining
  if (isPrinting && printStartTime) {
    const elapsedMs = Date.now() - printStartTime;
    const elapsedFormatted = formatDuration(elapsedMs);
    setText("job-time-elapsed", elapsedFormatted);
    
    // Estimate remaining time based on progress
    if (percentage > 0 && percentage < 100) {
      const remainingPercentage = 100 - percentage;
      const estimatedTotalMs = (elapsedMs / percentage) * 100;
      const remainingMs = (remainingPercentage / 100) * estimatedTotalMs;
      const remainingFormatted = formatDuration(remainingMs);
      setText("job-time-remaining", remainingFormatted);
    } else if (percentage >= 100) {
      setText("job-time-remaining", "Complete");
    } else {
      setText("job-time-remaining", "Calculating...");
    }
  } else {
    setText("job-time-elapsed", "0:00:00");
    setText("job-time-remaining", "--:--:--");
  }
  
  lastProgress = currentProgress;
  
  // Update thumbnail (placeholder for now)
  // In a real implementation, you'd fetch the actual thumbnail for the current file
  const thumbnailContainer = document.getElementById("job-thumbnail-container");
  if (isPrinting) {
    // Could add logic to load actual thumbnail here
    thumbnailContainer.innerHTML = `
      <div class="job-thumbnail-placeholder">
        <svg viewBox="0 0 24 24" width="32" height="32" fill="none" stroke="currentColor" stroke-width="1.5">
          <rect x="3" y="3" width="18" height="18" rx="2" ry="2"/>
          <circle cx="9" cy="9" r="2"/>
          <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/>
        </svg>
        <span>Print Preview</span>
      </div>
    `;
  } else {
    thumbnailContainer.innerHTML = `
      <div class="job-thumbnail-placeholder">
        <svg viewBox="0 0 24 24" width="32" height="32" fill="none" stroke="currentColor" stroke-width="1.5">
        <rect x="3" y="3" width="18" height="18" rx="2" ry="2"/>
        <circle cx="9" cy="9" r="2"/>
        <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/>
      </svg>
      <span>No preview available</span>
    </div>
    `;
  }
}

function formatDuration(ms) {
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  
  if (hours > 0) {
    return `${hours}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
  } else {
    return `${minutes}:${seconds.toString().padStart(2, '0')}`;
function renderFiles(files) {
  const filesState = document.getElementById("filesState");
  const list = document.getElementById("filesList");
  list.innerHTML = "";
  filesState.textContent = `${files.length} files loaded`;

  for (const file of files) {
    const item = document.createElement("li");
    const displayName = file.name.split("/").pop();

    const copy = document.createElement("div");
    copy.className = "file-copy";
    copy.innerHTML = `<div class="file-name">${displayName}</div><div class="file-meta">${file.isActive ? "Running on printer" : "Stored on printer"}</div>`;

    const actions = document.createElement("div");
    actions.className = "file-actions";

    const startButton = document.createElement("button");
    startButton.type = "button";
    startButton.textContent = "Print";
    startButton.addEventListener("click", () => runAction(`/api/printers/${printerId}/start-file?file_name=${encodeURIComponent(displayName)}`, "POST", `Print started for ${displayName}`));

    const deleteButton = document.createElement("button");
    deleteButton.type = "button";
    deleteButton.textContent = "Delete";
    deleteButton.addEventListener("click", () => runAction(`/api/printers/${printerId}/delete-file?file_name=${encodeURIComponent(displayName)}`, "POST", `Delete sent for ${displayName}`));

    const thumbLink = document.createElement("a");
    thumbLink.className = "link-button";
    thumbLink.href = `/api/printers/${printerId}/file-thumbnail?file_name=${encodeURIComponent(displayName)}`;
    thumbLink.target = "_blank";
    thumbLink.rel = "noreferrer";
    thumbLink.textContent = "Thumb";

    actions.append(startButton, deleteButton, thumbLink);
    item.append(copy, actions);
    list.appendChild(item);
  }
}

async function runAction(url, method, successMessage) {
  setStatus("Working...");
  try {
    await getJson(url, { method });
    setStatus(successMessage);
    await refresh();
  } catch (error) {
    setStatus(error.message);
  }
}

async function uploadFile(event) {
  event.preventDefault();
  const input = document.getElementById("uploadInput");
  const file = input.files?.[0];
  if (!file) {
    document.getElementById("uploadStatus").textContent = "Choose a file first.";
    return;
  }

  const formData = new FormData();
  formData.append("file", file, file.name);
  formData.append("file_name", file.name);
  formData.append("print_now", String(document.getElementById("printNow").checked));

  document.getElementById("uploadStatus").textContent = `Uploading ${file.name}...`;
  try {
    await getJson(`/api/printers/${printerId}/upload-file`, { method: "POST", body: formData });
    document.getElementById("uploadStatus").textContent = `Uploaded ${file.name}`;
    input.value = "";
    await refresh();
  } catch (error) {
    document.getElementById("uploadStatus").textContent = error.message;
  }
}

document.getElementById("refreshButton").addEventListener("click", refresh);
document.getElementById("pauseButton").addEventListener("click", () => runAction(`/api/printers/${printerId}/pause`, "POST", "Pause sent"));
document.getElementById("resumeButton").addEventListener("click", () => runAction(`/api/printers/${printerId}/resume`, "POST", "Resume sent"));
document.getElementById("uploadForm").addEventListener("submit", uploadFile);

refresh();
