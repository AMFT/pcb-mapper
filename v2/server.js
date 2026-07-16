const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = 8092;
const PROJECTS_DIR = path.join(__dirname, 'projects');
const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp'];

// Ensure projects directory exists
if (!fs.existsSync(PROJECTS_DIR)) fs.mkdirSync(PROJECTS_DIR, { recursive: true });

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));

function normalizeOpenAIBaseUrl(baseUrl) {
  const raw = (baseUrl || '').trim() || 'http://localhost:1234/v1';
  const url = new URL(raw);
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url.toString().replace(/\/+$/, '');
}

function makeChatCompletionsEndpoint(baseUrl) {
  const normalized = normalizeOpenAIBaseUrl(baseUrl);
  return normalized.endsWith('/chat/completions') ? normalized : `${normalized}/chat/completions`;
}

function makeModelsEndpoint(baseUrl) {
  const normalized = normalizeOpenAIBaseUrl(baseUrl)
    .replace(/\/chat\/completions$/, '')
    .replace(/\/completions$/, '');
  return `${normalized}/models`;
}

function hasProjectImage(projectName, side) {
  return IMAGE_EXTS.some(ext => fs.existsSync(path.join(PROJECTS_DIR, projectName, `${side}${ext}`)));
}

function summarizeUpstreamError(text, status) {
  const raw = (text || '').trim();
  if (!raw) return `Upstream returned HTTP ${status}`;
  if (/Cloudflare Access/i.test(raw) || /App AUD:/i.test(raw)) {
    return 'Cloudflare Access blocked the model endpoint. The PCB Mapper server needs permission to reach that tunnel, or the /v1 API path must bypass Access.';
  }
  if (/^\s*</.test(raw)) {
    const title = raw.match(/<title[^>]*>(.*?)<\/title>/is)?.[1]?.replace(/\s+/g, ' ').trim();
    return title ? `Upstream returned HTML instead of JSON: ${title}` : `Upstream returned HTML instead of JSON (HTTP ${status})`;
  }
  return raw.length > 700 ? `${raw.slice(0, 700)}...` : raw;
}

function normalizeModelsPayload(data) {
  const byId = new Map();
  const addModel = (m) => {
    const id = m.id || m.model || m.name;
    const name = m.name || m.model || m.id;
    if (!id && !name) return;
    const key = id || name;
    const prior = byId.get(key) || { id, name, capabilities: [], raw: {} };
    const caps = [
      ...(prior.capabilities || []),
      ...(m.capabilities || []),
      ...(m.meta?.capabilities || []),
    ].filter(Boolean);
    byId.set(key, {
      id: prior.id || id,
      name: prior.name || name,
      capabilities: [...new Set(caps)],
      raw: { ...prior.raw, ...m },
    });
  };
  if (Array.isArray(data?.models)) data.models.forEach(addModel);
  if (Array.isArray(data?.data)) data.data.forEach(addModel);
  return [...byId.values()];
}

// Multer storage — store images in projects/<name>/
const storage = multer.diskStorage({
  destination(req, file, cb) {
    const dir = path.join(PROJECTS_DIR, req.params.name);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename(req, file, cb) {
    const side = req.params.side; // 'top' or 'bottom'
    const ext = (path.extname(file.originalname) || '.jpg').toLowerCase();
    cb(null, `${side}${ext}`);
  },
});
const upload = multer({ storage, limits: { fileSize: 50 * 1024 * 1024 } });

// GET /api/projects — list all projects
app.get('/api/projects', (req, res) => {
  try {
    if (!fs.existsSync(PROJECTS_DIR)) return res.json([]);
    const entries = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true });
    const projects = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const jsonPath = path.join(PROJECTS_DIR, entry.name, 'project.json');
      if (!fs.existsSync(jsonPath)) continue;
      try {
        const data = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        const stat = fs.statSync(jsonPath);
        projects.push({
          name: entry.name,
          boardName: data.boardName || entry.name,
          boardWidth: data.boardWidth || 0,
          boardHeight: data.boardHeight || 0,
          components: (data.components || []).length,
          markers: (data.markers || []).length,
          savedAt: stat.mtimeMs,
          hasTopImage: hasProjectImage(entry.name, 'top'),
          hasBottomImage: hasProjectImage(entry.name, 'bottom'),
        });
      } catch (e) {
        // skip malformed
      }
    }
    projects.sort((a, b) => b.savedAt - a.savedAt);
    res.json(projects);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/projects/:name — save project JSON
app.post('/api/projects/:name', (req, res) => {
  try {
    const dir = path.join(PROJECTS_DIR, req.params.name);
    fs.mkdirSync(dir, { recursive: true });
    const jsonPath = path.join(dir, 'project.json');
    fs.writeFileSync(jsonPath, JSON.stringify(req.body, null, 2), 'utf8');
    res.json({ ok: true, name: req.params.name });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/projects/:name — load project JSON
app.get('/api/projects/:name', (req, res) => {
  try {
    const jsonPath = path.join(PROJECTS_DIR, req.params.name, 'project.json');
    if (!fs.existsSync(jsonPath)) return res.status(404).json({ error: 'Project not found' });
    const data = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/projects/:name — delete project
app.delete('/api/projects/:name', (req, res) => {
  try {
    const dir = path.join(PROJECTS_DIR, req.params.name);
    if (!fs.existsSync(dir)) return res.status(404).json({ error: 'Project not found' });
    fs.rmSync(dir, { recursive: true, force: true });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/projects/:name/images/:side — upload board image
app.post('/api/projects/:name/images/:side', upload.single('image'), (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const side = req.params.side;
    const ext = path.extname(req.file.filename).toLowerCase();
    // Remove old images for this side (different extension)
    const dir = path.join(PROJECTS_DIR, req.params.name);
    for (const ext2 of IMAGE_EXTS) {
      const old = path.join(dir, `${side}${ext2}`);
      if (old !== req.file.path && fs.existsSync(old)) fs.unlinkSync(old);
    }
    const url = `/api/projects/${req.params.name}/images/${side}`;
    res.json({ ok: true, url, filename: req.file.filename });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/projects/:name/images/:side — serve board image
app.get('/api/projects/:name/images/:side', (req, res) => {
  const dir = path.join(PROJECTS_DIR, req.params.name);
  const side = req.params.side;
  for (const ext of IMAGE_EXTS) {
    const imgPath = path.join(dir, `${side}${ext}`);
    if (fs.existsSync(imgPath)) {
      const mimeMap = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };
      res.setHeader('Content-Type', mimeMap[ext] || 'image/jpeg');
      return res.sendFile(imgPath);
    }
  }
  res.status(404).json({ error: 'Image not found' });
});

// POST /api/ai/validate — validate an OpenAI-compatible endpoint/model
app.post('/api/ai/validate', async (req, res) => {
  try {
    const { baseUrl, apiKey, model } = req.body || {};
    const endpoint = makeModelsEndpoint(baseUrl);
    const headers = { Accept: 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const upstream = await fetch(endpoint, { headers });
    const text = await upstream.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return res.status(upstream.ok ? 502 : upstream.status).json({
        ok: false,
        error: summarizeUpstreamError(text, upstream.status),
      });
    }
    if (!upstream.ok) return res.status(upstream.status).json({ ok: false, error: data.error?.message || data.error || `HTTP ${upstream.status}` });

    const models = normalizeModelsPayload(data);
    const selected = (model || '').trim();
    const match = selected ? models.find(m => m.id === selected || m.name === selected) : null;
    const capabilities = match?.capabilities || [];
    const hasVision = capabilities.some(c => /vision|image|multimodal/i.test(String(c)));

    res.json({
      ok: true,
      endpoint,
      modelFound: selected ? !!match : false,
      selectedModel: match || null,
      capabilities,
      hasVision,
      models: models.map(m => ({ id: m.id, name: m.name, capabilities: m.capabilities })),
      warning: match && !hasVision ? 'Selected model is reachable, but it does not advertise vision/image capability.' : '',
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /api/ai/chat — proxy to a local OpenAI-compatible chat completions API
app.post('/api/ai/chat', async (req, res) => {
  const controller = new AbortController();
  const timeoutMs = 180000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const {
      baseUrl,
      apiKey,
      model,
      messages,
      temperature = 0.2,
      max_tokens = 4096,
      response_format = null,
      chat_template_kwargs = null,
    } = req.body || {};
    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: 'messages must be a non-empty array' });
    }

    const endpoint = makeChatCompletionsEndpoint(baseUrl);
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const payload = {
      model: model || 'local-model',
      messages,
      temperature,
      max_tokens: Math.min(Math.max(Number(max_tokens) || 4096, 256), 8192),
    };
    if (response_format) payload.response_format = response_format;
    if (chat_template_kwargs && typeof chat_template_kwargs === 'object') {
      payload.chat_template_kwargs = chat_template_kwargs;
    }

    const upstream = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    const text = await upstream.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: summarizeUpstreamError(text, upstream.status) };
    }

    if (!upstream.ok) return res.status(upstream.status).json(data);
    res.json(data);
  } catch (err) {
    const timedOut = err.name === 'AbortError';
    res.status(timedOut ? 504 : 500).json({
      error: timedOut ? `Model request timed out after ${Math.round(timeoutMs / 1000)} seconds` : err.message,
    });
  } finally {
    clearTimeout(timer);
  }
});

app.listen(PORT, () => {
  console.log(`PCB Mapper v2 running at http://localhost:${PORT}`);
});
