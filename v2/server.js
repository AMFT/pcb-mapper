const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

loadLocalEnv(path.join(__dirname, '.env.local'));

const app = express();
const PORT = 8092;
const PROJECTS_DIR = path.join(__dirname, 'projects');
const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp'];
const AI_BASE_URL = process.env.PCB_AI_BASE_URL || 'https://odoo-api-r730.jnissi.com/v1';
const AI_API_KEY = process.env.PCB_AI_API_KEY || '';
const AI_VISION_MODEL = process.env.PCB_AI_VISION_MODEL || 'qwen3-vl:8b';
const AI_CHAT_MODEL = process.env.PCB_AI_CHAT_MODEL || 'qwen3.6-35b-a3b-q4km.gguf';
const SAM2_BASE_URL = normalizeServiceBaseUrl(process.env.PCB_SAM2_BASE_URL || 'http://192.168.3.99:8091');
const SAM2_BEARER = process.env.PCB_SAM2_BEARER || '';
const SAM2_AUTOMASK_PATH = normalizeApiPath(process.env.PCB_SAM2_AUTOMASK_PATH || '/v1/sam2/automask');

// Ensure projects directory exists
if (!fs.existsSync(PROJECTS_DIR)) fs.mkdirSync(PROJECTS_DIR, { recursive: true });

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));

function loadLocalEnv(filename) {
  if (!fs.existsSync(filename)) return;
  const lines = fs.readFileSync(filename, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || line.trim().startsWith('#') || process.env[match[1]] != null) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    process.env[match[1]] = value;
  }
}

function normalizeServiceBaseUrl(baseUrl) {
  const url = new URL(baseUrl);
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url.toString().replace(/\/+$/, '');
}

function normalizeApiPath(value) {
  return `/${String(value || '').trim().replace(/^\/+|\/+$/g, '')}`;
}

function boundedNumber(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(min, Math.min(max, number)) : fallback;
}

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

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const text = await response.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: summarizeUpstreamError(text, response.status) };
    }
    return { response, data };
  } finally {
    clearTimeout(timer);
  }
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

// POST /api/analysis/status - validate the complete image-analysis pipeline.
app.post('/api/analysis/status', async (req, res) => {
  const { baseUrl, apiKey, model } = req.body || {};
  const effectiveBaseUrl = baseUrl || AI_BASE_URL;
  const effectiveApiKey = apiKey || AI_API_KEY;
  const selectedModel = (model || AI_VISION_MODEL).trim();
  try {
    const modelHeaders = { Accept: 'application/json' };
    if (effectiveApiKey) modelHeaders.Authorization = `Bearer ${effectiveApiKey}`;
    const modelRequest = fetchJsonWithTimeout(makeModelsEndpoint(effectiveBaseUrl), { headers: modelHeaders });
    const samRequest = fetchJsonWithTimeout(`${SAM2_BASE_URL}/health`, { headers: { Accept: 'application/json' } });
    const [{ response: modelResponse, data: modelData }, { response: samResponse, data: samData }] = await Promise.all([modelRequest, samRequest]);

    const models = modelResponse.ok ? normalizeModelsPayload(modelData) : [];
    const modelFound = models.some(item => item.id === selectedModel || item.name === selectedModel);
    const samHealthy = samResponse.ok && samData?.ok !== false;
    const tokenConfigured = !!SAM2_BEARER;
    const ok = modelResponse.ok && modelFound && samHealthy && tokenConfigured;
    res.status(ok ? 200 : 503).json({
      ok,
      model: {
        ok: modelResponse.ok && modelFound,
        selected: selectedModel,
        error: modelResponse.ok ? (modelFound ? '' : 'Configured image analysis model was not found') : (modelData.error?.message || modelData.error || `HTTP ${modelResponse.status}`),
      },
      segmentation: {
        ok: samHealthy && tokenConfigured,
        serviceHealthy: samHealthy,
        tokenConfigured,
        model: samData?.model || '',
        device: samData?.gpu_name || samData?.device || '',
        error: !samHealthy ? (samData.error?.message || samData.error || `HTTP ${samResponse.status}`) : (!tokenConfigured ? 'SAM 2 bearer token is not configured on the PCB Mapper server' : ''),
      },
    });
  } catch (err) {
    res.status(503).json({ ok: false, error: err.name === 'AbortError' ? 'Analysis service validation timed out' : err.message });
  }
});

// POST /api/sam2/segment - keep the SAM bearer token on the server.
app.post('/api/sam2/segment', async (req, res) => {
  const { image, prompts } = req.body || {};
  if (!SAM2_BEARER) return res.status(503).json({ error: 'SAM 2 bearer token is not configured on the PCB Mapper server' });
  if (typeof image !== 'string' || !image.startsWith('data:image/')) return res.status(400).json({ error: 'image must be a data image URL' });
  if (!Array.isArray(prompts) || prompts.length === 0) return res.status(400).json({ error: 'prompts must be a non-empty array' });
  if (prompts.length > 128) return res.status(400).json({ error: 'A maximum of 128 segmentation prompts is supported' });

  try {
    const { response, data } = await fetchJsonWithTimeout(`${SAM2_BASE_URL}/v1/sam2/segment`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${SAM2_BEARER}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ image, prompts }),
    }, 120000);
    if (!response.ok) return res.status(response.status).json(data);
    res.json(data);
  } catch (err) {
    res.status(err.name === 'AbortError' ? 504 : 502).json({
      error: err.name === 'AbortError' ? 'SAM 2 request timed out after 120 seconds' : err.message,
    });
  }
});

// Optional unprompted masks for regions the color hierarchy cannot classify.
app.post('/api/sam2/automask', async (req, res) => {
  const { image, options = {} } = req.body || {};
  if (!SAM2_BEARER) return res.status(503).json({ error: 'SAM 2 bearer token is not configured on the PCB Mapper server' });
  if (typeof image !== 'string' || !image.startsWith('data:image/')) return res.status(400).json({ error: 'image must be a data image URL' });
  if (!options || typeof options !== 'object' || Array.isArray(options)) return res.status(400).json({ error: 'options must be an object' });

  const automaskOptions = {
    points_per_side: boundedNumber(options.points_per_side, 8, 64, 24),
    pred_iou_thresh: boundedNumber(options.pred_iou_thresh, 0.5, 0.99, 0.86),
    stability_score_thresh: boundedNumber(options.stability_score_thresh, 0.5, 0.99, 0.92),
    min_mask_region_area: boundedNumber(options.min_mask_region_area, 0, 100000, 64),
    max_masks: boundedNumber(options.max_masks, 1, 1024, 384),
  };
  try {
    const { response, data } = await fetchJsonWithTimeout(`${SAM2_BASE_URL}${SAM2_AUTOMASK_PATH}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${SAM2_BEARER}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ image, options: automaskOptions }),
    }, 240000);
    if (response.status === 404 || response.status === 405) {
      return res.status(501).json({
        error: 'The SAM 2 service does not expose automatic mask generation yet',
        fallback: 'hierarchical-feature-maps',
      });
    }
    if (!response.ok) return res.status(response.status).json(data);
    res.json(data);
  } catch (err) {
    res.status(err.name === 'AbortError' ? 504 : 502).json({
      error: err.name === 'AbortError' ? 'SAM 2 automatic-mask request timed out after 240 seconds' : err.message,
      fallback: 'hierarchical-feature-maps',
    });
  }
});

// POST /api/ai/validate — validate an OpenAI-compatible endpoint/model
app.post('/api/ai/validate', async (req, res) => {
  try {
    const { baseUrl, apiKey, model } = req.body || {};
    const endpoint = makeModelsEndpoint(baseUrl || AI_BASE_URL);
    const headers = { Accept: 'application/json' };
    const effectiveApiKey = apiKey || AI_API_KEY;
    if (effectiveApiKey) headers.Authorization = `Bearer ${effectiveApiKey}`;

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
    const selected = (model || AI_VISION_MODEL).trim();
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
      purpose = 'vision',
    } = req.body || {};
    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: 'messages must be a non-empty array' });
    }

    const endpoint = makeChatCompletionsEndpoint(baseUrl || AI_BASE_URL);
    const headers = { 'Content-Type': 'application/json' };
    const effectiveApiKey = apiKey || AI_API_KEY;
    if (effectiveApiKey) headers.Authorization = `Bearer ${effectiveApiKey}`;

    const payload = {
      model: model || (purpose === 'repair' || purpose === 'chat' ? AI_CHAT_MODEL : AI_VISION_MODEL),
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
