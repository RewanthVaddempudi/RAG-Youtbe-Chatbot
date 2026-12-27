const BACKEND_URL = "https://rag-youtbe-chatbot.onrender.com";

async function updateStatus() {
  const statusEl = document.getElementById("status");
  try {
    const res = await fetch(`${BACKEND_URL}/health`);
    if (res.ok) {
      statusEl.textContent = "Backend: Connected";
      statusEl.className = "status online";
    } else {
      statusEl.textContent = "Backend: Error";
      statusEl.className = "status offline";
    }
  } catch {
    statusEl.textContent = "Backend: Offline (run python backend.py)";
    statusEl.className = "status offline";
  }
}

async function sendToActiveTab(type) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  chrome.tabs.sendMessage(tab.id, { type }).catch(() => {});
  window.close();
}

document.getElementById("show-btn").addEventListener("click", () => sendToActiveTab("SHOW_PANEL"));
document.getElementById("reset-btn").addEventListener("click", () => sendToActiveTab("RESET_LAYOUT"));

updateStatus();
