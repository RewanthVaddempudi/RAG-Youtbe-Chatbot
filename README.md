# RAG YouTube Chatbot

A lightweight **YouTube RAG (Retrieval-Augmented Generation)** assistant with a **Chrome extension** that automatically opens a draggable, resizable chat popup on any YouTube video.

## Features
- **Auto-popup Chrome extension** on YouTube (`/watch` and `/shorts`)
- **Customizable layout** — drag to move, drag the bottom-right corner to resize, minimize to a floating pill, or reset position/size (saved in `chrome.storage.local`)
- **Keyboard & scroll isolated** — typing `Space`, `k`, `m`, etc. never controls the video; hovering/scrolling the chat never leaks to YouTube thumbnails or page scroll
- **Modern dark-glass UI** with Markdown rendering, animated loading timer, one-click Copy button, and quick-action chips
- **Fast lightweight backend** — FastAPI + `rank_bm25` + LangChain + Groq (`openai/gpt-oss-120b`), uses ~40 MB RAM and starts in <1s (ready for **Render Free Tier**)
- **Fast summarization** — single-pass for shorter videos, parallel map-reduce for long videos, plus in-memory caching

## Project Structure
```
RAG-Youtbe-Chatbot/
├── backend.py            # FastAPI RAG & summarization server
├── requirements.txt      # Lightweight Python dependencies
├── render.yaml           # Render Free Tier blueprint
├── Dockerfile            # Optional Docker setup
├── Youtube.ipynb         # Original notebook exploration (FAISS + HuggingFace)
├── .env.example          # Environment variable template
└── extension/            # Manifest V3 Chrome extension (HTML/CSS/JS)
    ├── manifest.json
    ├── panel.html
    ├── styles.css
    ├── content.js
    ├── popup.html
    └── popup.js
```

## Local Setup

1. **Install dependencies**
   ```bash
   pip install -r requirements.txt
   ```
2. **Configure your Groq API key**
   ```bash
   cp .env.example .env
   ```
   Set `GROQ_API_KEY` in `.env` (get a key from [Groq Console](https://console.groq.com/keys)).
3. **Run the backend**
   ```bash
   python backend.py
   ```
   Runs at `http://127.0.0.1:8000` (health check: `GET /health`).

## Load the Chrome Extension
1. Open `chrome://extensions/`
2. Enable **Developer mode** (top right)
3. Click **Load unpacked** and select the `extension/` folder
4. Open any YouTube video — the popup appears automatically!

## Deploy Backend to Render (Free Tier)
1. Go to [dashboard.render.com](https://dashboard.render.com) → **New → Web Service**
2. Connect this GitHub repository (`RAG-Youtbe-Chatbot`)
3. Render automatically reads `render.yaml` (`plan: free`, `runtime: python`)
4. Add environment variable: **`GROQ_API_KEY`**
5. Click **Deploy** and update `BACKEND_URL` in `extension/content.js`, `extension/popup.js`, and `host_permissions` in `extension/manifest.json` with your Render URL.

> **Note:** YouTube occasionally blocks transcript requests from cloud data-center IPs. If that happens, run `backend.py` locally or pass the transcript directly to the `/ask` and `/summarize` endpoints (both accept an optional `transcript` field).
