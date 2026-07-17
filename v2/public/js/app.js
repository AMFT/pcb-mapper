/**
 * PCB Mapper v2 — App Orchestrator
 * Bridges the toolbar event bus to canvas engine, data model, and APIs.
 * toolbar.js owns all UI wiring; this file owns all business logic.
 */

import {
  initCanvas, setTool, setLayer, loadBoardImage, applyAlignment, flipBottom,
  zoomToFit, setZoom, getZoom, undo, redo, setGridVisible, setSnapToGrid,
  syncPositions, rebuildCanvas, selectItem, exportMarkdown,
  confirmComponent, confirmPour, deleteById, startNetFrom, getCanvasInstance,
  highlightNet, clearNetHighlight, setMarkerType,
} from './canvas.js';

import {
  createBoard, serialize, deserialize, addMarker, addSMDPad, addTrace,
} from './data.js';

import {
  initApp, on, showToast, setZoomDisplay, setBoardName, setCursorPosition,
  setSelectionInfo, setAutoSaveState, renderRecentBoards, updatePartsPanel,
  switchPanelTab,
} from './toolbar.js';

import { exportGerber } from './gerber.js';
import { openGerberPreview, closeGerberPreview } from './gerber-preview.js';
import { analyzeBoard, getSuggestions, acceptSuggestion, rejectSuggestion, clearSuggestions } from './trace-suggest.js';
import { open3DViewer, close3DViewer } from './viewer3d.js';
import { canonicalizeAnalysisGeometry } from './analysis-geometry.mjs';
import { buildSam2Prompts, sam2MasksToGeometry } from './sam2-geometry.mjs';
import { createAnalysisTiles, mapTileGeometryToImage, mergeAnalysisGeometry } from './analysis-tiles.mjs';
import { analyzeHierarchicalImage } from './hierarchical-analysis.mjs';
import { analysisSideForLayer, normalizeAnalysisSide, recommendationSide } from './analysis-side.mjs';
import { initDecoders } from './decoders.js';

// ─── State ─────────────────────────────────────────────────────────────────────
let board = null;
let projectName = null;
let autoSaveTimer = null;
let canvasReady = false;
let aiValidation = null;
const API = '/api/projects';
const FEATURE_CALIBRATION_KEY = 'pcbmapper-feature-calibration-v1';

// ─── Bootstrap ────────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async () => {
  // Init toolbar UI (menus, panels, shortcuts)
  try { initApp(); } catch (e) { console.warn('Toolbar init partial:', e); }

  // Init component decoders in resistor panel
  const resTab = document.getElementById('tab-resistor');
  if (resTab) initDecoders(resTab, resTab);

  // Show landing page
  _showLanding();

  // Load recent boards from server
  await _loadRecentBoards();

  // Wire all toolbar events to canvas/data operations
  _wireEvents();

  // Wire tool buttons (HTML onclick)
  document.querySelectorAll('.tool-btn').forEach(b => {
    b.addEventListener('click', () => {
      const tool = b.dataset.tool;
      if (tool && canvasReady) {
        setTool(tool);
        document.querySelectorAll('.tool-btn').forEach(x => x.classList.toggle('active', x.dataset.tool === tool));
        document.getElementById('st-tool').textContent = tool[0].toUpperCase() + tool.slice(1);
      }
    });
  });

  // Wire panel tabs
  document.querySelectorAll('.ptab').forEach(t => {
    t.addEventListener('click', () => {
      document.querySelectorAll('.ptab').forEach(x => x.classList.remove('active'));
      document.querySelectorAll('.pcontent').forEach(x => x.classList.remove('active'));
      t.classList.add('active');
      const tabEl = document.getElementById('tab-' + t.dataset.tab);
      if (tabEl) tabEl.classList.add('active');
    });
  });
});

// ─── Recent boards ────────────────────────────────────────────────────────────
async function _loadRecentBoards() {
  let boards = [];
  try {
    const projects = await _apiGet(API);
    boards = projects.map(p => ({
      path: p.name,
      name: p.boardName || p.name,
      date: p.savedAt ? new Date(p.savedAt).toLocaleDateString() : '—',
      components: p.components || 0,
      markers: p.markers || 0,
      dims: p.boardWidth && p.boardHeight ? `${p.boardWidth}×${p.boardHeight}mm` : '',
      hasTopImage: !!p.hasTopImage,
      hasBottomImage: !!p.hasBottomImage,
    }));
  } catch {
    // Server not available — try localStorage
    try {
      boards = JSON.parse(localStorage.getItem('pcbmapper-recent') || '[]');
    } catch { /* empty */ }
  }

  // Try toolbar.js renderRecentBoards, but also render directly into HTML
  try { renderRecentBoards(boards); } catch { /* toolbar version may fail */ }

  // Direct render into the HTML's #recent-list
  const list = document.getElementById('recent-list');
  if (!list) return;
  if (!boards.length) {
    list.innerHTML = '<li style="color:#555;cursor:default;border:none;background:none">No recent boards</li>';
    return;
  }
  list.innerHTML = boards.map(b => `
    <li data-path="${_esc(b.path)}">
      <div>
        <div class="board-name">${_esc(b.name)}</div>
        <div class="board-meta">${b.dims ? b.dims + ' · ' : ''}${b.components} components · ${b.markers} markers · ${b.date}</div>
      </div>
    </li>
  `).join('');
  list.querySelectorAll('li[data-path]').forEach(li => {
    li.addEventListener('click', async () => {
      const path = li.dataset.path;
      try {
        const data = await _apiGet(`${API}/${path}`);
        board = deserialize(data);
        projectName = path;
        _hideElement('landing');
        _initCanvasForBoard(board);
        await _loadPersistedProjectImages(path);
        showToast(`Opened "${board.boardName}"`, 'success');
      } catch (e) {
        showToast('Failed to open: ' + e.message, 'error');
      }
    });
  });
}

// ─── Canvas init ──────────────────────────────────────────────────────────────
function _initCanvasForBoard(boardData) {
  board = boardData;
  canvasReady = false;
  initCanvas('board-canvas', board, {
    onToolChange: (event, data) => {
      if (event === 'component:bounds') {
        // Show the component modal
        const modal = document.getElementById('comp-modal');
        if (modal) modal.style.display = 'flex';
        setTimeout(() => document.getElementById('cm-label')?.focus(), 100);
      } else if (event === 'component:pinplace') {
        const banner = document.getElementById('pin-banner');
        const bannerText = document.getElementById('pin-banner-text');
        if (banner && bannerText) {
          bannerText.textContent = `${data.label}: Place pin ${data.startNum + data.placed} (${data.placed}/${data.pinCount} done)`;
          banner.style.display = 'block';
        }
      } else if (event === 'component:done' || event === 'component:cancelled') {
        const banner = document.getElementById('pin-banner');
        if (banner) banner.style.display = 'none';
        _afterMutation();
      } else if (event === 'pour:confirm') {
        // Show the pour modal
        const modal = document.getElementById('pour-modal');
        if (modal) modal.style.display = 'flex';
        setTimeout(() => document.getElementById('pm-label')?.focus(), 100);
      }
    },
    onSelectionChange: (selected) => {
      // Clear net highlight when clicking elsewhere
      clearNetHighlight();
      document.querySelectorAll('#cl-net li.highlighted').forEach(x => x.classList.remove('highlighted'));

      if (!selected || !selected.length) {
        setSelectionInfo('');
        const propsEl = document.getElementById('props');
        if (propsEl) propsEl.innerHTML = '<p style="color:#666">Select an element</p>';
        return;
      }
      const obj = selected[0];
      if (obj?.pcb) {
        setSelectionInfo(`${obj.pcb.t} — ${obj.pcb.label || obj.pcb.id}`);
        _renderProps(obj);
      }
    },
    onDataChange: (updatedBoard) => {
      board = updatedBoard;
      _afterMutation();
    },
    onStatusUpdate: (msg) => {
      const st = document.getElementById('st-info');
      if (st) st.textContent = msg || 'Ready';
      const stTool = document.getElementById('st-tool');
      if (stTool && !msg?.includes(',')) stTool.textContent = '';
    },
  });

  canvasReady = true;
  window._fabricCanvas = getCanvasInstance();
  window._board = board;
  try { setBoardName(board.boardName || 'Untitled'); } catch { /* toolbar may not have this */ }
  const nameEl = document.getElementById('menu-board-name');
  if (nameEl) nameEl.textContent = board.boardName || 'Untitled';
  _refreshPartsPanel();

  // Canvas mouse move → cursor position in status bar
  const canvasEl = document.getElementById('board-canvas');
  if (canvasEl) {
    canvasEl.addEventListener('mousemove', () => {
      const z = getZoom();
      setZoomDisplay(Math.round(z * 100));
    });
  }
}

// ─── Event wiring ─────────────────────────────────────────────────────────────
function _wireEvents() {

  // ── New board ──────────────────────────────────────────────────────────────
  on('newBoard', async (data) => {
    board = createBoard(data.name, data.w || 0, data.h || 0);
    projectName = _slugify(data.name) + '_' + Date.now();
    _hideElement('landing');
    _initCanvasForBoard(board);
    showToast(`Board "${data.name}" created`, 'success');
    _saveToServer();
    // Show tutorial on first board
    const tutorial = document.getElementById('tutorial-toast');
    if (tutorial) tutorial.style.display = 'block';
  });

  // ── Open recent board ─────────────────────────────────────────────────────
  on('openRecentBoard', async ({ path }) => {
    try {
      const data = await _apiGet(`${API}/${path}`);
      board = deserialize(data);
      projectName = path;
      _hideElement('landing');
      _initCanvasForBoard(board);
      // Load server images
      await _loadPersistedProjectImages(path);
      showToast(`Opened "${board.boardName}"`, 'success');
    } catch (err) {
      showToast('Failed to open: ' + err.message, 'error');
    }
  });

  // ── File open (drag/drop or picker) ───────────────────────────────────────
  on('fileOpen', async ({ file }) => {
    await _openSelectedFile(file);
  });

  // ── Tool change ────────────────────────────────────────────────────────────
  on('toolChange', ({ tool }) => {
    if (!canvasReady) return;
    const toolMap = { select: 'select', pan: 'pan', marker: 'marker', component: 'component',
      smd: 'smd', net: 'net', trace: 'trace', pour: 'pour', punchout: 'punchout',
      outline: 'outline', align: 'align', measure: 'measure' };
    if (toolMap[tool]) setTool(toolMap[tool]);
    const stTool = document.getElementById('st-tool');
    if (stTool) stTool.textContent = tool[0].toUpperCase() + tool.slice(1);
    // Show/hide marker type bar
    const mtBar = document.getElementById('marker-type-bar');
    if (mtBar) mtBar.style.display = tool === 'marker' ? 'flex' : 'none';
  });

  // ── Layer change ───────────────────────────────────────────────────────────
  on('layerChange', ({ layer }) => {
    if (!canvasReady) return;
    setLayer(layer);
    _syncAnalysisSideFromLayer(layer);
  });

  // ── Undo / Redo ────────────────────────────────────────────────────────────
  on('undo', () => { if (!canvasReady) return; undo(); _afterMutation(); });
  on('redo', () => { if (!canvasReady) return; redo(); _afterMutation(); });

  // ── Delete ─────────────────────────────────────────────────────────────────
  on('deleteSelected', () => {
    if (!canvasReady) return;
    const canvas = getCanvasInstance();
    if (!canvas) return;
    const active = canvas.getActiveObjects();
    active.forEach(o => { if (o.pcb?.id) deleteById(o.pcb.id); });
    canvas.discardActiveObject();
    canvas.requestRenderAll();
    _afterMutation();
  });

  // ── Zoom ───────────────────────────────────────────────────────────────────
  on('zoom', ({ delta }) => {
    if (!canvasReady) return;
    const newZ = Math.min(Math.max(getZoom() + delta * getZoom(), 0.05), 30);
    setZoom(newZ);
    setZoomDisplay(Math.round(newZ * 100));
  });
  on('zoomFit', () => { if (!canvasReady) return; zoomToFit(); setZoomDisplay(Math.round(getZoom() * 100)); });
  on('resetView', () => { if (!canvasReady) return; setZoom(1); setZoomDisplay(100); });

  // ── Grid / Snap / Rulers ───────────────────────────────────────────────────
  on('toggleGrid', ({ visible }) => { if (canvasReady) setGridVisible(visible); });
  on('toggleSnap', ({ enabled }) => { if (canvasReady) setSnapToGrid(enabled); });
  on('toggleRulers', () => { /* rulers optional enhancement */ });

  // ── Save ───────────────────────────────────────────────────────────────────
  on('save', () => _saveToServer());
  on('saveAs', () => _saveAsFile());

  // ── Board name ─────────────────────────────────────────────────────────────
  on('boardNameChange', ({ name }) => {
    if (board) board.boardName = name;
    _scheduleAutoSave();
  });

  // ── Flip / Align ──────────────────────────────────────────────────────────
  on('flipBoard', () => { if (canvasReady) { flipBottom(); _scheduleAutoSave(); } });
  on('alignSelected', () => { if (canvasReady) { applyAlignment(); _scheduleAutoSave(); } });

  // ── 3D View ────────────────────────────────────────────────────────────────
  on('view3d', () => {
    if (!board) return;
    syncPositions();
    open3DViewer(board);
  });

  // ── Export ────────────────────────────────────────────────────────────────
  on('export', async ({ format }) => {
    if (!board) return;
    syncPositions();
    switch (format) {
      case 'gerber':
        window.doGerberPreview?.();
        break;
      case 'netlist': {
        const md = exportMarkdown();
        _download(md, (board.boardName || 'pcb') + '-netlist.md', 'text/markdown');
        showToast('Netlist exported', 'success');
        break;
      }
      case 'json': {
        const json = JSON.stringify(serialize(board), null, 2);
        _download(json, (board.boardName || 'pcb') + '.json', 'application/json');
        showToast('JSON exported', 'success');
        break;
      }
      case 'bom':
        _exportBOM();
        break;
      default:
        showToast(`Export format "${format}" not yet implemented`, 'info');
    }
  });

  // ── Select component (from parts panel) ───────────────────────────────────
  on('selectComponent', ({ id }) => {
    if (!canvasReady || !id) return;
    selectItem(id);
  });

  // ── Place component (from modal) ──────────────────────────────────────────
  on('placeComponent', (data) => {
    if (!canvasReady) return;
    confirmComponent(data.label, data.type, data.pinCount, data.value || '');
  });

  // ── Create pour (from modal) ──────────────────────────────────────────────
  on('createPour', (data) => {
    if (!canvasReady) return;
    confirmPour(data.label, data.netType, data.color || '#888888', (data.opacity || 25) / 100);
    _afterMutation();
  });

  // ── Select all / Deselect ──────────────────────────────────────────────────
  on('selectAll', () => {
    if (!canvasReady) return;
    getCanvasInstance()?.discardActiveObject();
    // Fabric select all selectable objects
    const objs = getCanvasInstance()?.getObjects().filter(o => o.selectable);
    if (objs?.length) {
      const sel = new fabric.ActiveSelection(objs, { canvas: getCanvasInstance() });
      getCanvasInstance().setActiveObject(sel);
      getCanvasInstance().requestRenderAll();
    }
  });
  on('deselect', () => { getCanvasInstance()?.discardActiveObject(); getCanvasInstance()?.requestRenderAll(); });

  // ── Nudge ──────────────────────────────────────────────────────────────────
  on('nudge', ({ dx, dy, big }) => {
    if (!canvasReady) return;
    const step = big ? 10 : 1;
    const canvas = getCanvasInstance();
    canvas?.getActiveObjects().forEach(o => {
      o.set({ left: (o.left || 0) + dx * step, top: (o.top || 0) + dy * step });
      o.setCoords();
    });
    canvas?.requestRenderAll();
    _scheduleAutoSave();
  });

  // ── Board image upload buttons ────────────────────────────────────────────
  document.getElementById('img-top')?.addEventListener('change', async e => {
    const f = e.target.files[0]; if (!f) return;
    if (!canvasReady) { board = createBoard('New Board'); projectName = 'board_' + Date.now(); _initCanvasForBoard(board); }
    await _uploadOrReadImage(f, 'top');
    await _saveToServer();
    e.target.value = '';
  });
  document.getElementById('img-bot')?.addEventListener('change', async e => {
    const f = e.target.files[0]; if (!f) return;
    if (!canvasReady) { board = createBoard('New Board'); projectName = 'board_' + Date.now(); _initCanvasForBoard(board); }
    await _uploadOrReadImage(f, 'bottom');
    await _saveToServer();
    e.target.value = '';
  });

  // ── Clear recent ──────────────────────────────────────────────────────────
  on('clearRecentBoards', async () => {
    // Delete all server projects? No — just clear localStorage cache
    localStorage.removeItem('pcbmapper-recent');
    await _loadRecentBoards();
  });

  // ── Pin cancel banner ──────────────────────────────────────────────────────
  document.getElementById('pin-cancel-btn')?.addEventListener('click', () => {
    setTool('select');
    const banner = document.getElementById('pin-banner');
    if (banner) banner.style.display = 'none';
  });
  window.cancelPinPlace = () => {
    setTool('select');
    const banner = document.getElementById('pin-banner');
    if (banner) banner.style.display = 'none';
  };

  // ── Tutorial ──────────────────────────────────────────────────────────────
  window.closeTutorial = () => {
    const t = document.getElementById('tutorial-toast');
    if (t) t.style.display = 'none';
  };

  // ── 3D viewer buttons ──────────────────────────────────────────────────────
  window.close3D = close3DViewer;
  window.set3DView = (v) => import('./viewer3d.js').then(m => m.set3DView(v));

  // ── Window globals for HTML onclick handlers ──────────────────────────────
  window.goHome = () => {
    if (board) _saveToServer();
    _showLanding();
    _loadRecentBoards();
  };
  window.doFlipBottom = () => { if (canvasReady) { flipBottom(); _scheduleAutoSave(); } };
  window.doApplyAlign = () => { if (canvasReady) { applyAlignment(); _scheduleAutoSave(); } };
  window.doToggleGrid = () => {
    const btn = document.getElementById('btn-grid');
    const on = btn?.classList.toggle('active');
    if (canvasReady) setGridVisible(!!on);
  };
  window.doToggleSnap = () => {
    const btn = document.getElementById('btn-snap');
    const on = btn?.classList.toggle('active');
    if (canvasReady) setSnapToGrid(!!on);
  };
  window.doUndo = () => { if (canvasReady) undo(); _afterMutation(); };
  window.doRedo = () => { if (canvasReady) redo(); _afterMutation(); };
  window.doSave = () => _saveToServer();
  window.doExportMD = () => {
    if (!board) return;
    syncPositions();
    const md = exportMarkdown();
    _download(md, (board.boardName || 'pcb') + '-bom.md', 'text/markdown');
    showToast('BOM exported', 'success');
  };
  window.doExportGerber = async () => {
    if (!board) return;
    syncPositions();
    try {
      showToast('Generating Gerber files…', 'info');
      const zip = await exportGerber(board);
      const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${board.boardName || 'pcb'}-gerber.zip`;
      a.click();
      showToast(`Gerber exported (${(blob.size / 1024).toFixed(0)} KB)`, 'success');
    } catch (e) {
      showToast('Gerber export failed: ' + e.message, 'error');
      console.error(e);
    }
  };
  // ── Trace Detection / AI Suggestions ────────────────────────────────────────
  let suggestionOverlays = [];
  let lastAnalysisImageObj = null;
  let aiChatMessages = [];
  let aiRecommendations = null;
  let aiRecommendationOverlays = [];
  let aiRecommendationOverlayById = new Map();
  let lastAnalysisReport = null;
  let lastFeatureMap = null;

  window.doDetectTraces = () => {
    if (!board || !canvasReady) { showToast('Load a board first', 'warning'); return; }
    _runModelBoardAnalysis();
    // Switch to AI tab
    document.querySelectorAll('.ptab').forEach(x => x.classList.remove('active'));
    document.querySelectorAll('.pcontent').forEach(x => x.classList.remove('active'));
    document.querySelector('.ptab[data-tab=suggest]')?.classList.add('active');
    document.getElementById('tab-suggest')?.classList.add('active');
  };

  document.getElementById('btn-analyze')?.addEventListener('click', () => _runModelBoardAnalysis());
  document.getElementById('ai-side')?.addEventListener('change', event => _showAnalysisSide(event.target.value));

  _setAiValidated(false, 'Checking analysis engine...', 'warn');
  _validateAiConnection({ silent: true });
  document.getElementById('btn-ai-validate')?.addEventListener('click', () => _validateAiConnection());
  document.getElementById('btn-ai-send')?.addEventListener('click', () => _sendAiChat());
  _loadFeatureCalibrationUi();
  document.querySelectorAll('[data-sample-color]').forEach(button => {
    button.addEventListener('click', () => _beginFeatureColorSample(button.dataset.sampleColor));
  });
  document.querySelectorAll('.feature-calibration input').forEach(input => {
    input.addEventListener('input', () => _saveFeatureCalibrationUi());
    input.addEventListener('change', () => _saveFeatureCalibrationUi());
  });

  document.getElementById('detect-threshold')?.addEventListener('input', (e) => {
    const val = (parseInt(e.target.value) / 100).toFixed(2);
    document.getElementById('detect-thresh-val').textContent = val;
  });

  document.getElementById('analysis-map-mode')?.addEventListener('change', (e) => {
    _toggleAnalysisMap(e.target.value);
  });

  document.getElementById('btn-accept-all')?.addEventListener('click', () => {
    if (aiRecommendations) {
      _acceptAiRecommendations();
      return;
    }
    getSuggestions().filter(s => !s.rejected).forEach(s => _acceptSuggestion(s.id));
    _renderSuggestionList();
    showToast('All suggestions accepted as traces', 'success');
  });

  document.getElementById('btn-reject-all')?.addEventListener('click', () => {
    if (aiRecommendations) {
      const pending = _aiRecommendationEntries(aiRecommendations).filter(entry => entry.decision === 'pending');
      pending.forEach(entry => _setAiRecommendationDecision(entry.id, 'rejected'));
      pending.forEach(entry => _styleAiRecommendationOverlay(entry.id, false));
      _renderSuggestionList();
      showToast(`${pending.length} recommendation${pending.length === 1 ? '' : 's'} rejected`, 'info');
      return;
    }
    clearSuggestions();
    _clearSuggestionOverlays();
    _renderSuggestionList();
    _clearAnalysisReport();
    showToast('Suggestions cleared', 'info');
  });

  async function _runModelBoardAnalysis() {
    if (!board) return;
    if (!aiValidation?.ok) {
      const ready = await _validateAiConnection({ silent: true });
      if (!ready) {
        showToast('Analysis engine is not ready', 'warning');
        return;
      }
    }

    syncPositions();
    const requestedSide = _getSelectedImageSide();
    const imgObj = _getBoardImageObject(requestedSide);
    if (!imgObj) {
      showToast(`No ${_getSelectedImageSide()} image loaded — load a photo first`, 'warning');
      return;
    }

    const analyzeBtn = document.getElementById('btn-analyze');
    if (analyzeBtn) { analyzeBtn.disabled = true; analyzeBtn.textContent = 'Analyzing...'; }
    _clearSuggestionOverlays();
    _clearAiRecommendationOverlays();
    lastFeatureMap = null;
    _toggleAnalysisMap('none');
    aiRecommendations = null;
    lastAnalysisImageObj = imgObj;
    lastAnalysisReport = {
      status: 'running',
      side: requestedSide,
      startedAt: new Date().toISOString(),
    };
    _renderAnalysisDetails();
    showToast(`Analyzing ${imgObj.pcb?.side || 'board'} image...`, 'info', 3000);

    let rawResponse = '';
    try {
      const analysisImage = await _prepareImageForAnalysis(imgObj, 2048);
      const side = requestedSide;
      _showAnalysisSide(side);
      lastAnalysisReport = {
        ...lastAnalysisReport,
        image: {
          originalWidth: analysisImage.originalWidth,
          originalHeight: analysisImage.originalHeight,
          transmittedWidth: analysisImage.width,
          transmittedHeight: analysisImage.height,
          format: analysisImage.format,
        },
      };
      _renderAnalysisDetails();
      if (analyzeBtn) analyzeBtn.textContent = 'Finding candidates';
      const candidateResult = analyzeHierarchicalImage(
        analysisImage.canvas.getContext('2d').getImageData(0, 0, analysisImage.width, analysisImage.height),
        analysisImage.width,
        analysisImage.height,
        _featureCandidateOptions(),
      );
      lastFeatureMap = candidateResult.featureMap;
      _toggleAnalysisMap(document.getElementById('analysis-map-mode')?.value || 'none');
      const hierarchy = candidateResult.diagnostics.hierarchy || {};
      const planned = {
        geometry: candidateResult.geometry,
        rejected: [],
        sourceKeys: ['hierarchical-feature-maps'],
        usedRepair: false,
        tiles: {
          completed: hierarchy.tiles || 1,
          total: hierarchy.tiles || 1,
          failed: 0,
          depthCounts: hierarchy.depthCounts || {},
        },
        rawPreview: JSON.stringify(candidateResult.diagnostics, null, 2),
      };
      rawResponse = planned.rawPreview;
      const deterministicOutline = planned.geometry.outline.map(point => ({ ...point }));
      const calibration = candidateResult.diagnostics.calibration || {};
      const deterministicTraces = calibration.copper ? planned.geometry.traces.map(trace => ({ ...trace, points: trace.points.map(point => ({ ...point })) })) : [];
      const deterministicSilkscreen = calibration.silkscreen ? planned.geometry.silkscreen.map(item => ({ ...item })) : [];
      const samPlan = buildSam2Prompts({
        ...planned.geometry,
        outline: [],
        traces: calibration.copper ? [] : planned.geometry.traces,
        silkscreen: calibration.silkscreen ? [] : planned.geometry.silkscreen,
      }, { maxPrompts: 768 });

      lastAnalysisReport = {
        ...lastAnalysisReport,
        status: samPlan.prompts.length ? 'segmenting' : 'processing',
        modelPath: calibration.copper || calibration.silkscreen ? 'Hierarchical calibrated maps + SAM 2 refinement' : 'Hierarchical feature maps + SAM 2 masks',
        segmentation: { prompts: samPlan.prompts.length, masks: 0, batches: Math.ceil(samPlan.prompts.length / 96) },
      };
      _renderAnalysisDetails();
      let segmented = {
        geometry: { holes: [], pads: [], traces: [], silkscreen: [], outline: [], notes: [] },
        diagnostics: { prompts: 0, masks: 0, rejected: [] },
      };
      if (samPlan.prompts.length) {
        showToast(`Tracing ${samPlan.prompts.length} ambiguous region${samPlan.prompts.length === 1 ? '' : 's'}...`, 'info', 3000);
        const samResponse = await _callSam2Batched(analysisImage.dataUrl, samPlan.prompts, progress => {
          lastAnalysisReport = {
            ...lastAnalysisReport,
            segmentation: { ...lastAnalysisReport.segmentation, ...progress },
          };
          _renderAnalysisDetails();
          if (analyzeBtn) analyzeBtn.textContent = `Tracing ${progress.completed}/${progress.batches}`;
        });
        segmented = sam2MasksToGeometry(samResponse, samPlan.seeds, analysisImage);
      }
      segmented.geometry.outline = deterministicOutline;
      segmented.geometry.traces.push(...deterministicTraces);
      segmented.geometry.silkscreen.push(...deterministicSilkscreen);
      const refinedPayload = {
        image_visible: planned.geometry.imageVisible,
        reason: planned.geometry.reason,
        ...segmented.geometry,
        notes: [...(planned.geometry.notes || []), ...(segmented.geometry.notes || [])],
      };
      const canonical = canonicalizeAnalysisGeometry(refinedPayload, analysisImage);
      const brightDrills = canonical.geometry.holes.filter(hole => /^drill\s/i.test(hole.label || ''));
      const deduplicated = mergeAnalysisGeometry([{
        ...canonical.geometry,
        holes: canonical.geometry.holes.filter(hole => !/^drill\s/i.test(hole.label || '')),
      }], { holeDistance: 0.005, padDistance: 0.006, traceDistance: 0.004, silkDistance: 0.005 });
      deduplicated.holes = [...brightDrills, ...deduplicated.holes];
      const finalCanonical = canonicalizeAnalysisGeometry({ image_visible: canonical.geometry.imageVisible, ...deduplicated }, analysisImage);
      aiRecommendations = _normalizeAiRecommendations(finalCanonical.geometry, imgObj);
      lastAnalysisReport = {
        ...lastAnalysisReport,
        status: finalCanonical.diagnostics.acceptedTotal ? 'recommendations' : 'fallback',
        completedAt: new Date().toISOString(),
        accepted: finalCanonical.diagnostics.accepted,
        rejected: [...planned.rejected, ...segmented.diagnostics.rejected, ...canonical.diagnostics.rejected, ...finalCanonical.diagnostics.rejected],
        sourceKeys: planned.sourceKeys,
        imageVisible: finalCanonical.geometry.imageVisible,
        reason: finalCanonical.geometry.reason,
        notes: finalCanonical.geometry.notes,
        modelPath: lastAnalysisReport.modelPath,
        segmentation: {
          prompts: segmented.diagnostics.prompts,
          masks: segmented.diagnostics.masks,
          batches: Math.ceil(samPlan.prompts.length / 96),
        },
        tiles: planned.tiles,
        rawPreview: planned.rawPreview,
      };
      _drawAiRecommendationOverlays(aiRecommendations);
      _renderSuggestionList();
      _renderAnalysisDetails();
      const total = _countAiRecommendations(aiRecommendations);
      if (!total) {
        showToast('Analysis returned no usable geometry; trying marker-based fallback...', 'warning');
        aiRecommendations = null;
        _clearAiRecommendationOverlays();
        _runTraceDetection({ preserveReport: true, side: requestedSide });
        return;
      }
      showToast(`Found ${total} recommendation${total === 1 ? '' : 's'}`, total ? 'success' : 'info');
    } catch (err) {
      lastAnalysisReport = {
        ...lastAnalysisReport,
        status: 'fallback',
        completedAt: new Date().toISOString(),
        error: err.message,
        modelPath: err.repairedText ? 'Image analysis + failed summary conversion' : 'Image analysis',
        rawPreview: _analysisResponsePreview(rawResponse, err.repairedText),
      };
      _renderAnalysisDetails();
      showToast('Board analysis was unusable; running pixel fallback...', 'warning');
      _runTraceDetection({ preserveReport: true, side: requestedSide });
    } finally {
      if (analyzeBtn) { analyzeBtn.disabled = false; analyzeBtn.textContent = 'Analyze Board Image'; }
    }
  }

  function _runTraceDetection({ preserveReport = false, side = _getSelectedImageSide() } = {}) {
    const requestedSide = normalizeAnalysisSide(side);
    if (!board) return;
    if (!preserveReport) {
      lastAnalysisReport = {
        status: 'pixel-analysis',
        side: requestedSide,
        startedAt: new Date().toISOString(),
      };
    }
    syncPositions();

    // Find the board image on the canvas
    const canvasInst = getCanvasInstance();
    if (!canvasInst) return;

    const imgObj = _getBoardImageObject(requestedSide);
    if (!imgObj) {
      showToast(`No ${requestedSide} image loaded — load a photo first`, 'warning');
      return;
    }
    lastAnalysisImageObj = imgObj;

    showToast(`Analyzing ${imgObj.pcb?.side || 'board'} image for copper traces…`, 'info', 3000);

    // Get the image element
    const imgEl = imgObj.getElement();
    if (!imgEl) { showToast('Could not access image data', 'error'); return; }

    // Gather all markers with canvas positions
    const markers = board.markers.map(m => ({
      id: m.id,
      label: m.label,
      x: m.x,
      y: m.y,
      t: m.t,
      markerType: m.markerType,
    }));

    // Include component pins
    board.markers.filter(m => m.t === 'pin').forEach(m => {
      if (!markers.find(x => x.id === m.id)) {
        markers.push({ id: m.id, label: m.label, x: m.x, y: m.y, t: 'pin' });
      }
    });

    const threshold = (parseInt(document.getElementById('detect-threshold')?.value || 25)) / 100;

    // Map through the full image transform, including rotation and reflection.
    const imgW = imgEl.naturalWidth || imgEl.width;
    const imgH = imgEl.naturalHeight || imgEl.height;

    const imageMarkers = markers.map(m => ({
      ...m,
      ..._canvasPointToImageSource(m, imgObj, imgW, imgH),
    })).filter(m => m.x >= 0 && m.x < imgW && m.y >= 0 && m.y < imgH);

    if (imageMarkers.length < 2) {
      lastAnalysisReport = {
        ...lastAnalysisReport,
        status: 'needs-markers',
        pixel: { markerCount: imageMarkers.length, threshold, suggestions: 0 },
      };
      _renderAnalysisDetails();
      showToast('Need at least 2 markers on the board image to detect traces', 'warning');
      return;
    }

    // Run analysis
    const results = analyzeBoard(imgEl, imageMarkers, { threshold, step: 3, maxSuggestions: 40 });

    // Convert suggestion paths back to canvas coordinates
    results.forEach(sug => {
      sug.canvasPath = sug.path.map(p => _imageSourcePointToCanvas(p, imgObj, imgW, imgH));
    });

    _clearSuggestionOverlays();
    _drawSuggestionOverlays(results);
    _renderSuggestionList();

    const count = results.length;
    lastAnalysisReport = {
      ...lastAnalysisReport,
      status: count ? 'pixel-suggestions' : 'no-geometry',
      completedAt: new Date().toISOString(),
      pixel: { markerCount: imageMarkers.length, threshold, suggestions: count },
    };
    _renderAnalysisDetails();
    showToast(`Found ${count} potential trace${count !== 1 ? 's' : ''}`, count ? 'success' : 'info');
  }

  function _drawSuggestionOverlays(suggestions) {
    const canvasInst = getCanvasInstance();
    if (!canvasInst) return;

    suggestions.forEach((sug, idx) => {
      if (sug.rejected || !sug.canvasPath || sug.canvasPath.length < 2) return;

      const points = sug.canvasPath.map(p => ({ x: p.x, y: p.y }));
      const line = new fabric.Polyline(points, {
        fill: null,
        stroke: sug.accepted ? '#44cc44' : '#cc44cc',
        strokeWidth: 2,
        strokeDashArray: sug.accepted ? null : [6, 4],
        selectable: false,
        evented: false,
        opacity: 0.7,
      });
      line._isSuggestion = true;
      line._sugId = sug.id;
      canvasInst.add(line);
      suggestionOverlays.push(line);
    });

    canvasInst.requestRenderAll();
  }

  function _clearSuggestionOverlays() {
    const canvasInst = getCanvasInstance();
    if (!canvasInst) return;
    suggestionOverlays.forEach(o => canvasInst.remove(o));
    suggestionOverlays = [];
    // Also remove heatmap overlay
    canvasInst.getObjects().filter(o => o._isHeatmap).forEach(o => canvasInst.remove(o));
    canvasInst.requestRenderAll();
  }

  function _acceptSuggestion(sugId) {
    const sug = acceptSuggestion(sugId);
    if (!sug || !sug.canvasPath || sug.canvasPath.length < 2) return;

    // Create a real trace from the suggestion
    const traceId = 'o' + (board.idCounter++);
    const trace = {
      id: traceId,
      t: 'trace',
      points: sug.canvasPath.map(p => ({ x: p.x, y: p.y })),
      width: 9,
      layer: 'top',
    };
    board.traces.push(trace);

    // Remove the suggestion overlay and redraw as accepted
    const canvasInst = getCanvasInstance();
    const overlay = suggestionOverlays.find(o => o._sugId === sugId);
    if (overlay && canvasInst) {
      overlay.set({ stroke: '#44cc44', strokeDashArray: null, opacity: 0.9 });
      canvasInst.requestRenderAll();
    }

    // Rebuild the trace on canvas
    rebuildCanvas(board);
    _afterMutation();
  }

  function _renderSuggestionList() {
    const el = document.getElementById('suggest-results');
    if (!el) return;
    if (aiRecommendations) {
      const entries = _aiRecommendationEntries(aiRecommendations);
      const count = entries.length;
      if (!count && !(aiRecommendations.notes || []).length) {
        el.innerHTML = '<p style="color:#555;font-size:11px">No recommendations returned.</p>';
      } else {
        const totals = ['pending', 'accepted', 'rejected'].map(decision => `${decision} ${entries.filter(entry => entry.decision === decision).length}`).join(' · ');
        const groups = [
          ['Holes', entries.filter(entry => entry.kind === 'hole')],
          ['Pads', entries.filter(entry => entry.kind === 'pad')],
          ['Traces', entries.filter(entry => entry.kind === 'trace')],
          ['Silkscreen', entries.filter(entry => entry.kind === 'silkscreen')],
          ['Outline', entries.filter(entry => entry.kind === 'outline')],
        ].filter(([, items]) => items.length);
        const rows = groups.map(([label, items], groupIndex) => `
          <details class="rec-group" ${groupIndex === 0 ? 'open' : ''}>
            <summary class="rec-group-title"><span>${label}</span><span>${items.length}</span></summary>
            ${items.map(entry => _aiRecommendationRow(entry)).join('')}
          </details>`).join('');
        const notes = (aiRecommendations.notes || []).map(n => `<div class="rec-note">${_esc(n)}</div>`).join('');
        el.innerHTML = `<div class="rec-summary">${_esc(totals)}</div>${rows}${notes}`;
      }
      const actions = document.getElementById('suggest-actions');
      actions.style.display = count ? 'flex' : 'none';
      document.getElementById('btn-accept-all').disabled = !_countAiRecommendations(aiRecommendations, 'pending');
      document.getElementById('btn-reject-all').disabled = !_countAiRecommendations(aiRecommendations, 'pending');
      return;
    }
    const sugs = getSuggestions();

    if (!sugs.length) {
      el.innerHTML = '<p style="color:#555;font-size:11px">No suggestions. Load a board photo and place markers, then click Analyze.</p>';
      return;
    }

    el.innerHTML = sugs.map(s => {
      const conf = (s.confidence * 100).toFixed(0);
      const color = s.accepted ? '#44cc44' : s.rejected ? '#cc4444' : '#cc44cc';
      const icon = s.accepted ? '✓' : s.rejected ? '✕' : '?';
      return `<div style="padding:4px 0;border-bottom:1px solid #0f3460;display:flex;gap:6px;align-items:center;font-size:11px">
        <span style="color:${color};font-weight:bold;min-width:16px">${icon}</span>
        <span style="flex:1">${_esc(s.from.label)} → ${_esc(s.to.label)}</span>
        <span style="color:#888;font-size:10px">${conf}%</span>
        ${!s.accepted && !s.rejected ? `<button onclick="window._acceptSug('${s.id}')" style="padding:2px 6px;background:#1a3a1a;color:#44cc44;border:1px solid #0f3460;border-radius:3px;cursor:pointer;font-size:10px">✓</button>
        <button onclick="window._rejectSug('${s.id}')" style="padding:2px 6px;background:#3a1a1a;color:#cc4444;border:1px solid #0f3460;border-radius:3px;cursor:pointer;font-size:10px">✕</button>` : ''}
      </div>`;
    }).join('');

    document.getElementById('suggest-actions').style.display = sugs.length ? 'flex' : 'none';
  }

  window._acceptSug = (id) => { _acceptSuggestion(id); _renderSuggestionList(); };
  window._rejectSug = (id) => {
    rejectSuggestion(id);
    const canvasInst = getCanvasInstance();
    const overlay = suggestionOverlays.find(o => o._sugId === id);
    if (overlay && canvasInst) { canvasInst.remove(overlay); canvasInst.requestRenderAll(); }
    _renderSuggestionList();
  };
  window._hoverAiRec = (id, active) => _styleAiRecommendationOverlay(id, active);
  window._acceptAiRec = id => _acceptAiRecommendation(id);
  window._rejectAiRec = id => _rejectAiRecommendation(id);

  function _aiRecommendationRow(entry) {
    const item = entry.item;
    const confidence = item.confidence == null ? '' : `${Math.round(item.confidence * 100)}%`;
    const label = entry.kind === 'hole' ? (item.label || item.type || 'hole')
      : entry.kind === 'pad' ? (item.label || 'pad')
        : entry.kind === 'trace' ? (item.label || `trace with ${(item.points || []).length} points`)
          : entry.kind === 'silkscreen' ? (item.text || 'silkscreen') : 'board outline';
    const detail = entry.kind === 'trace' ? `${(item.points || []).length} pts · ${Math.round(item.width || 0)} px`
      : entry.kind === 'pad' ? `${Math.round(item.w || 0)} × ${Math.round(item.h || 0)} px`
        : entry.kind === 'outline' ? `${(item.points || []).length} vertices`
          : Number.isFinite(item.x) && Number.isFinite(item.y) ? `${Math.round(item.x)}, ${Math.round(item.y)}` : '';
    const icon = entry.decision === 'accepted' ? '✓' : entry.decision === 'rejected' ? '✕' : '•';
    return `<div class="rec-row ${entry.decision}" data-rec-id="${_esc(entry.id)}" onmouseenter="window._hoverAiRec('${entry.id}',true)" onmouseleave="window._hoverAiRec('${entry.id}',false)">
      <span class="rec-state">${icon}</span>
      <span class="rec-copy"><strong>${_esc(label)}</strong><small>${_esc(detail)}</small></span>
      <span class="rec-confidence">${confidence}</span>
      ${entry.decision === 'pending' ? `<span class="rec-actions"><button title="Accept suggestion" aria-label="Accept suggestion" onclick="window._acceptAiRec('${entry.id}')">✓</button><button title="Reject suggestion" aria-label="Reject suggestion" onclick="window._rejectAiRec('${entry.id}')">✕</button></span>` : ''}
    </div>`;
  }

  function _parseAiJson(text) {
    const raw = String(text || '').trim();
    const candidates = [raw];
    for (const match of raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) candidates.push(match[1].trim());
    candidates.push(..._findJsonObjects(raw));
    for (let i = candidates.length - 1; i >= 0; i--) {
      try {
        const parsed = JSON.parse(candidates[i]);
        if (_looksLikeBoardAnalysis(parsed)) return parsed;
      } catch { /* try the next candidate */ }
    }
    const preview = raw.replace(/\s+/g, ' ').slice(0, 220);
    throw new Error(`Model did not return valid JSON. First text: ${preview || 'empty response'}`);
  }

  function _looksLikeBoardAnalysis(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    return ['image_visible', 'holes', 'vias', 'pads', 'traces', 'tracks', 'silkscreen', 'outline', 'board_outline', 'notes']
      .some(key => Object.prototype.hasOwnProperty.call(value, key));
  }

  function _findJsonObjects(text) {
    const objects = [];
    for (let start = 0; start < text.length; start++) {
      if (text[start] !== '{') continue;
      let depth = 0;
      let inString = false;
      let escaped = false;
      for (let end = start; end < text.length; end++) {
        const char = text[end];
        if (inString) {
          if (escaped) escaped = false;
          else if (char === '\\') escaped = true;
          else if (char === '"') inString = false;
          continue;
        }
        if (char === '"') inString = true;
        else if (char === '{') depth++;
        else if (char === '}' && --depth === 0) {
          objects.push(text.slice(start, end + 1));
          break;
        }
      }
    }
    return objects;
  }

  async function _parseOrRepairAiJson(raw, schemaPrompt) {
    try {
      return { value: _parseAiJson(raw), usedRepair: false, repairedText: '' };
    } catch (firstErr) {
      showToast('Model returned text; converting to JSON...', 'warning');
      const repaired = await _callAiChat({
        stage: 'json repair',
        jsonMode: true,
        maxTokens: 8192,
        messages: [
          { role: 'system', content: '/no_think\nConvert PCB analysis text into valid JSON. Return one JSON object only, with no markdown or reasoning. Preserve every distinct visible feature from the source and do not summarize or sample the arrays.' },
          { role: 'user', content: `/no_think\n${schemaPrompt}\n\nExtract all geometry supported by this source model response:\n${String(raw || '').slice(0, 28000)}` },
        ],
      });
      try {
        return { value: _parseAiJson(repaired), usedRepair: true, repairedText: repaired };
      } catch (repairErr) {
        repairErr.repairedText = repaired;
        throw repairErr;
      }
    }
  }

  async function _planFullBoardGeometry(analysisImage, side, onProgress) {
    const overviewTile = {
      id: 'overview', x: 0, y: 0,
      width: analysisImage.width, height: analysisImage.height,
      imageWidth: analysisImage.width, imageHeight: analysisImage.height,
    };
    const tiles = createAnalysisTiles(analysisImage.width, analysisImage.height, { tileSize: 1280, overlap: 192 });
    const work = [
      { tile: overviewTile, dataUrl: analysisImage.dataUrl, overview: true },
      ...tiles.map(tile => ({ tile, dataUrl: _analysisTileDataUrl(analysisImage.canvas, tile), overview: false })),
    ];
    const geometries = [];
    const rejected = [];
    const sourceKeys = new Set();
    const previews = [];
    let usedRepair = false;

    for (let index = 0; index < work.length; index++) {
      const item = work[index];
      onProgress?.({ completed: index, total: work.length, current: item.tile.id, failed: rejected.length });
      const prompt = _analysisTilePrompt(item.tile, side, item.overview);
      try {
        const raw = await _callAiChat({
          stage: 'analysis',
          jsonMode: true,
          maxTokens: item.overview ? 2048 : 8192,
          messages: [
            { role: 'system', content: '/no_think\nYou locate visible PCB geometry. Return only one JSON object with no markdown, reasoning, or commentary.' },
            { role: 'user', content: [
              { type: 'text', text: prompt },
              { type: 'image_url', image_url: { url: item.dataUrl } },
            ] },
          ],
        });
        const parsed = await _parseOrRepairAiJson(raw, prompt);
        const canonical = canonicalizeAnalysisGeometry(parsed.value, { width: item.tile.width, height: item.tile.height });
        Object.keys(parsed.value || {}).forEach(key => sourceKeys.add(key));
        rejected.push(...canonical.diagnostics.rejected.map(entry => ({ ...entry, tile: item.tile.id })));
        geometries.push(mapTileGeometryToImage(canonical.geometry, item.tile));
        usedRepair ||= parsed.usedRepair;
        previews.push(`${item.tile.id}:\n${_analysisResponsePreview(raw, parsed.repairedText).slice(0, 1400)}`);
      } catch (error) {
        rejected.push({ tile: item.tile.id, reason: error.message });
        previews.push(`${item.tile.id}: ERROR ${error.message}`);
      }
      onProgress?.({ completed: index + 1, total: work.length, current: item.tile.id, failed: rejected.length });
    }
    if (!geometries.length) throw new Error('No analysis tile returned usable geometry');
    return {
      geometry: mergeAnalysisGeometry(geometries),
      rejected,
      sourceKeys: [...sourceKeys].sort(),
      usedRepair,
      tiles: { completed: work.length, total: work.length, failed: rejected.filter(entry => entry.tile && !entry.kind).length },
      rawPreview: previews.join('\n\n').slice(0, 10000),
    };
  }

  function _analysisTilePrompt(tile, side, overview) {
    const schema = '{"image_visible":true,"reason":"","holes":[],"pads":[],"traces":[],"silkscreen":[],"outline":[],"notes":[]}';
    if (overview) return `/no_think
This is a complete ${side} PCB image overview. Locate only the board boundary as an ordered outline polygon normalized from 0 to 1. Do not enumerate holes, pads, traces, or text in this overview pass. Return schema ${schema}.`;
    return `/no_think
This is tile ${tile.id} of a ${side} PCB image. Exhaustively list every clearly visible feature in this tile; do not return a sample or stop after a small number.
All coordinates and sizes must be normalized from 0 to 1 relative to this tile.
- holes: every distinct drilled opening. Use through-hole for component pins or large plated holes, via for small plated interconnects, and testpoint only when visually supported.
- pads: every distinct copper pad without a drilled opening. Do not duplicate through-hole annular rings as pads.
- traces: every visible copper centerline. Split branched copper into paths between endpoints, bends, and junctions. Include a point at every bend and give normalized width.
- silkscreen: every readable text/reference/value with its visual center and angle. Do not treat copper or solder mask as silkscreen.
- outline: always [] in tile passes.
Do not infer hidden connections. Features cut by a tile edge are valid and will be deduplicated later. Confidence must reflect visible evidence.
Return only this JSON shape: ${schema}`;
  }

  function _analysisTileDataUrl(sourceCanvas, tile) {
    const canvas = document.createElement('canvas');
    canvas.width = tile.width;
    canvas.height = tile.height;
    canvas.getContext('2d').drawImage(
      sourceCanvas,
      tile.x, tile.y, tile.width, tile.height,
      0, 0, tile.width, tile.height,
    );
    return canvas.toDataURL('image/png');
  }

  function _analysisResponsePreview(imageText, repairedText = '') {
    const sections = [];
    if (imageText) sections.push(`Image analysis response:\n${String(imageText).slice(0, 2800)}`);
    if (repairedText) sections.push(`Summary conversion response:\n${String(repairedText).slice(0, 1200)}`);
    return sections.join('\n\n').slice(0, 4000);
  }

  function _normalizeAiRecommendations(raw, imgObj) {
    const imgEl = imgObj.getElement();
    const imgW = imgEl.naturalWidth || imgEl.width;
    const imgH = imgEl.naturalHeight || imgEl.height;
    const toCanvas = p => _displayNormalizedPointToCanvas(p, imgObj, imgW, imgH);
    const widthToCanvas = value => Math.max(1, _num(value, 0) * imgW * Math.abs(imgObj.scaleX || 1));
    const heightToCanvas = value => Math.max(1, _num(value, 0) * imgH * Math.abs(imgObj.scaleY || 1));
    return {
      side: normalizeAnalysisSide(imgObj.pcb?.side),
      holes: (raw.holes || []).map((h, i) => ({ ...h, ...toCanvas(h), id: `ai_h_${i}`, kind: 'hole', decision: 'pending', confidence: _num(h.confidence, 0.5) })).filter(p => Number.isFinite(p.x) && Number.isFinite(p.y)),
      pads: (raw.pads || []).map((p, i) => ({ ...p, ...toCanvas(p), id: `ai_p_${i}`, kind: 'pad', decision: 'pending', confidence: _num(p.confidence, 0.5), w: widthToCanvas(p.w), h: heightToCanvas(p.h) })).filter(p => Number.isFinite(p.x) && Number.isFinite(p.y)),
      traces: (raw.traces || []).map((t, i) => ({
        ...t,
        id: `ai_t_${i}`,
        kind: 'trace',
        decision: 'pending',
        confidence: _num(t.confidence, 0.5),
        width: widthToCanvas(t.width),
        points: (t.points || []).map(p => toCanvas(p)).filter(p => Number.isFinite(p.x) && Number.isFinite(p.y)),
      })).filter(t => t.points.length >= 2),
      silkscreen: (raw.silkscreen || []).map((s, i) => ({ ...s, ...toCanvas(s), id: `ai_s_${i}`, kind: 'silkscreen', decision: 'pending', confidence: _num(s.confidence, 0.5), angle: _num(s.angle, 0), text: String(s.text || '').slice(0, 64), w: widthToCanvas(s.w), h: heightToCanvas(s.h) })).filter(s => s.text && Number.isFinite(s.x) && Number.isFinite(s.y)),
      outline: (raw.outline || []).map(p => toCanvas(p)).filter(p => Number.isFinite(p.x) && Number.isFinite(p.y)),
      outlineDecision: 'pending',
      notes: [
        raw.image_visible === false ? 'Model reported image_visible=false' : '',
        raw.reason ? `Reason: ${raw.reason}` : '',
        ...(raw.notes || []).map(String),
      ].filter(Boolean).slice(0, 10),
    };
  }

  function _displayNormalizedPointToCanvas(p, imgObj, imgW, imgH) {
    const displayedX = _num(p.x, NaN) * imgW;
    const displayedY = _num(p.y, NaN) * imgH;
    return _imageSourcePointToCanvas({
      x: imgObj.flipX ? imgW - displayedX : displayedX,
      y: imgObj.flipY ? imgH - displayedY : displayedY,
    }, imgObj, imgW, imgH);
  }

  function _imageSourcePointToCanvas(p, imgObj, imgW, imgH) {
    const point = fabric.util.transformPoint(
      new fabric.Point(_num(p.x, NaN) - imgW / 2, _num(p.y, NaN) - imgH / 2),
      imgObj.calcTransformMatrix(),
    );
    return { x: point.x, y: point.y };
  }

  function _canvasPointToImageSource(p, imgObj, imgW, imgH) {
    const inverse = fabric.util.invertTransform(imgObj.calcTransformMatrix());
    const point = fabric.util.transformPoint(new fabric.Point(p.x, p.y), inverse);
    return { x: point.x + imgW / 2, y: point.y + imgH / 2 };
  }

  function _drawAiRecommendationOverlays(rec) {
    const canvasInst = getCanvasInstance();
    if (!canvasInst) return;
    _clearAiRecommendationOverlays();
    (rec.holes || []).forEach(h => {
      const c = new fabric.Circle({ left: h.x, top: h.y, radius: h.type === 'via' ? 5 : 8, fill: 'rgba(255,170,0,0.3)', stroke: '#ffaa00', strokeWidth: 2, originX: 'center', originY: 'center', selectable: false, evented: false });
      _registerAiRecommendationOverlay(canvasInst, c, h, '#ffaa00');
    });
    (rec.pads || []).forEach(p => {
      const r = new fabric.Rect({ left: p.x, top: p.y, width: p.w, height: p.h, fill: 'rgba(0,204,170,0.25)', stroke: '#00ccaa', strokeWidth: 2, originX: 'center', originY: 'center', selectable: false, evented: false });
      _registerAiRecommendationOverlay(canvasInst, r, p, '#00ccaa');
    });
    (rec.traces || []).forEach(t => {
      const pl = new fabric.Polyline(t.points, { fill: null, stroke: '#cc44cc', strokeWidth: Math.max(2, t.width), strokeDashArray: [6, 4], selectable: false, evented: false, opacity: 0.8 });
      _registerAiRecommendationOverlay(canvasInst, pl, t, '#cc44cc');
    });
    (rec.silkscreen || []).forEach(s => {
      const overlay = s.w > 2 && s.h > 2
        ? new fabric.Rect({ left: s.x, top: s.y, width: s.w, height: s.h, angle: s.angle, fill: 'rgba(68,136,255,0.18)', stroke: '#4488ff', strokeWidth: 2, originX: 'center', originY: 'center', selectable: false, evented: false })
        : new fabric.Text(s.text, { left: s.x, top: s.y, angle: s.angle, fontSize: 14, fill: '#fff', backgroundColor: 'rgba(68,136,255,0.35)', originX: 'center', originY: 'center', selectable: false, evented: false });
      _registerAiRecommendationOverlay(canvasInst, overlay, s, '#4488ff');
    });
    if ((rec.outline || []).length >= 3) {
      const outline = { id: 'ai_o_0', kind: 'outline', decision: rec.outlineDecision || 'pending' };
      const polygon = new fabric.Polygon(rec.outline, { fill: 'rgba(255,255,255,0.03)', stroke: '#ffffff', strokeWidth: 2, strokeDashArray: [8, 4], selectable: false, evented: false });
      _registerAiRecommendationOverlay(canvasInst, polygon, outline, '#ffffff');
    }
    canvasInst.requestRenderAll();
  }

  function _registerAiRecommendationOverlay(canvasInst, overlay, item, color) {
    overlay._isAiRecommendation = true;
    overlay._recommendationId = item.id;
    overlay._recommendationColor = color;
    overlay._recommendationStrokeWidth = overlay.strokeWidth || 2;
    overlay.pcb = { t: 'analysis-recommendation', layer: recommendationSide(aiRecommendations, lastAnalysisImageObj?.pcb?.side) };
    aiRecommendationOverlays.push(overlay);
    aiRecommendationOverlayById.set(item.id, overlay);
    canvasInst.add(overlay);
    _styleAiRecommendationOverlay(item.id, false);
  }

  function _styleAiRecommendationOverlay(id, highlighted) {
    const overlay = aiRecommendationOverlayById.get(id);
    const entry = _findAiRecommendation(id);
    if (!overlay || !entry) return;
    const decision = entry.decision;
    const color = decision === 'accepted' ? '#44dd77' : decision === 'rejected' ? '#777777' : overlay._recommendationColor;
    overlay.set({
      stroke: highlighted ? '#ffff66' : color,
      strokeWidth: (overlay._recommendationStrokeWidth || 2) + (highlighted ? 3 : 0),
      strokeDashArray: decision === 'accepted' ? null : decision === 'rejected' ? [2, 6] : overlay.type === 'polyline' || overlay.type === 'polygon' ? [6, 4] : null,
      opacity: highlighted ? 1 : decision === 'rejected' ? 0.03 : decision === 'accepted' ? 0.78 : 0.12,
      shadow: highlighted ? new fabric.Shadow({ color: 'rgba(255,255,102,0.9)', blur: 14 }) : null,
    });
    if (highlighted) overlay.bringToFront();
    getCanvasInstance()?.requestRenderAll();
  }

  function _clearAiRecommendationOverlays() {
    const canvasInst = getCanvasInstance();
    if (!canvasInst) return;
    aiRecommendationOverlays.forEach(o => canvasInst.remove(o));
    aiRecommendationOverlays = [];
    aiRecommendationOverlayById.clear();
    canvasInst.getObjects().filter(o => o._isAiRecommendation).forEach(o => canvasInst.remove(o));
    canvasInst.requestRenderAll();
  }

  function _acceptAiRecommendations() {
    if (!aiRecommendations) return;
    const pending = _aiRecommendationEntries(aiRecommendations).filter(entry => entry.decision === 'pending');
    pending.forEach(entry => {
      _materializeAiRecommendation(entry);
      _setAiRecommendationDecision(entry.id, 'accepted');
    });
    rebuildCanvas(board);
    _drawAiRecommendationOverlays(aiRecommendations);
    _afterMutation();
    _renderSuggestionList();
    showToast(`${pending.length} recommendation${pending.length === 1 ? '' : 's'} accepted`, 'success');
  }

  function _acceptAiRecommendation(id) {
    const entry = _findAiRecommendation(id);
    if (!entry || entry.decision !== 'pending') return;
    _materializeAiRecommendation(entry);
    _setAiRecommendationDecision(id, 'accepted');
    rebuildCanvas(board);
    _drawAiRecommendationOverlays(aiRecommendations);
    _afterMutation();
    _renderSuggestionList();
  }

  function _rejectAiRecommendation(id) {
    const entry = _findAiRecommendation(id);
    if (!entry || entry.decision !== 'pending') return;
    _setAiRecommendationDecision(id, 'rejected');
    _styleAiRecommendationOverlay(id, false);
    _renderSuggestionList();
  }

  function _materializeAiRecommendation(entry) {
    const layer = recommendationSide(aiRecommendations, lastAnalysisImageObj?.pcb?.side, _getSelectedImageSide());
    const item = entry.item;
    if (entry.kind === 'hole') {
      const markerType = item.type === 'through-hole' ? 'hole' : item.type === 'testpoint' ? 'testpoint' : 'via';
      addMarker(board, { x: item.x, y: item.y, label: item.label || '', markerType, layer, holeSize: markerType === 'via' ? 6 : 11 });
    } else if (entry.kind === 'pad') {
      addSMDPad(board, { x: item.x, y: item.y, label: item.label || '', layer, padWidth: item.w, padHeight: item.h });
    } else if (entry.kind === 'trace') {
      addTrace(board, { points: item.points, layer, width: Math.max(1, item.width || 3) });
    } else if (entry.kind === 'silkscreen') {
      board.silkscreen = board.silkscreen || [];
      board.silkscreen.push({ id: 'o' + (board.idCounter++), t: 'silkscreen', shape: item.w > 2 && item.h > 2 ? 'region' : 'text', text: item.w > 2 && item.h > 2 ? '' : item.text, label: item.text, x: item.x, y: item.y, w: item.w, h: item.h, angle: item.angle || 0, layer, size: 14 });
    } else if (entry.kind === 'outline') {
      board.outline = aiRecommendations.outline.map(point => ({ ...point }));
    }
  }

  function _aiRecommendationEntries(rec) {
    if (!rec) return [];
    const entries = [];
    (rec.holes || []).forEach(item => entries.push({ id: item.id, kind: 'hole', item, decision: item.decision || 'pending' }));
    (rec.pads || []).forEach(item => entries.push({ id: item.id, kind: 'pad', item, decision: item.decision || 'pending' }));
    (rec.traces || []).forEach(item => entries.push({ id: item.id, kind: 'trace', item, decision: item.decision || 'pending' }));
    (rec.silkscreen || []).forEach(item => entries.push({ id: item.id, kind: 'silkscreen', item, decision: item.decision || 'pending' }));
    if ((rec.outline || []).length >= 3) entries.push({ id: 'ai_o_0', kind: 'outline', item: { id: 'ai_o_0', points: rec.outline }, decision: rec.outlineDecision || 'pending' });
    return entries;
  }

  function _findAiRecommendation(id) {
    return _aiRecommendationEntries(aiRecommendations).find(entry => entry.id === id) || null;
  }

  function _setAiRecommendationDecision(id, decision) {
    if (id === 'ai_o_0') aiRecommendations.outlineDecision = decision;
    else {
      const entry = _findAiRecommendation(id);
      if (entry) entry.item.decision = decision;
    }
  }

  function _countAiRecommendations(rec, decision = null) {
    const entries = _aiRecommendationEntries(rec);
    return decision ? entries.filter(entry => entry.decision === decision).length : entries.length;
  }

  function _renderAnalysisDetails() {
    const details = document.getElementById('analysis-details');
    const content = document.getElementById('analysis-details-content');
    if (!details || !content) return;
    const report = lastAnalysisReport;
    if (!report) {
      details.style.display = 'none';
      content.innerHTML = '';
      return;
    }

    const accepted = report.accepted || {};
    const acceptedText = ['holes', 'pads', 'traces', 'silkscreen', 'outline']
      .map(key => `${key} ${accepted[key] || 0}`)
      .join(', ');
    const imageText = report.image
      ? `${report.image.transmittedWidth}x${report.image.transmittedHeight} ${report.image.format} from ${report.image.originalWidth}x${report.image.originalHeight}`
      : 'Preparing image';
    const rows = [
      ['Status', _analysisStatusLabel(report.status)],
      ['Side', report.side || 'unknown'],
      ['Image', imageText],
      ['Model path', report.modelPath || 'Image analysis'],
      ['Detected', acceptedText],
      ['Image scan', report.tiles ? `${report.tiles.completed || 0}/${report.tiles.total || 0} views${report.tiles.failed ? `, ${report.tiles.failed} failed` : ''}` : 'not run'],
      ['Segmentation', report.segmentation ? `${report.segmentation.masks || 0}/${report.segmentation.prompts || 0} masks in ${report.segmentation.batches || 1} batch(es)` : 'not run'],
      ['Pixel fallback', report.pixel ? `${report.pixel.suggestions} suggestion(s), ${report.pixel.markerCount} marker(s), threshold ${report.pixel.threshold}` : 'not run'],
    ];
    const rejectionText = (report.rejected || []).slice(0, 12)
      .map(item => `${item.tile ? _esc(item.tile) : `${_esc(item.kind || 'geometry')}[${_esc(item.index ?? '?')}]`}: ${_esc(item.reason)}`)
      .join('<br>');
    const notes = [report.reason, ...(report.notes || [])].filter(Boolean).map(_esc).join('<br>');
    content.innerHTML = `
      <div class="analysis-details-grid">${rows.map(([label, value]) => `<strong>${_esc(label)}</strong><span>${_esc(value)}</span>`).join('')}</div>
      ${report.error ? `<div class="analysis-rejections">${_esc(report.error)}</div>` : ''}
      ${rejectionText ? `<div class="analysis-rejections"><strong>Rejected geometry</strong><br>${rejectionText}</div>` : ''}
      ${notes ? `<div style="margin-top:6px;line-height:1.4"><strong>Notes</strong><br>${notes}</div>` : ''}
      ${report.rawPreview ? `<details style="margin-top:6px"><summary>Response preview</summary><pre class="analysis-raw">${_esc(report.rawPreview)}</pre></details>` : ''}`;
    details.style.display = 'block';
  }

  function _analysisStatusLabel(status) {
    return ({
      running: 'Analyzing image',
      planning: 'Scanning full-resolution tiles',
      segmenting: 'Tracing visible regions',
      recommendations: 'Geometry recommendations ready',
      fallback: 'No accepted geometry; running pixel fallback',
      'pixel-analysis': 'Running pixel analysis',
      'pixel-suggestions': 'Pixel trace suggestions ready',
      'needs-markers': 'Pixel analysis needs at least two markers',
      'no-geometry': 'No usable geometry found',
      error: 'Analysis failed',
    })[status] || status || 'unknown';
  }

  function _clearAnalysisReport() {
    lastAnalysisReport = null;
    _renderAnalysisDetails();
  }

  function _toggleAnalysisMap(mode) {
    const canvasInst = getCanvasInstance();
    if (!canvasInst) return;

    canvasInst.getObjects().filter(o => o._isAnalysisMap).forEach(o => canvasInst.remove(o));
    if (!lastFeatureMap || mode === 'none') {
      canvasInst.requestRenderAll();
      return;
    }

    const values = mode === 'uncertainty'
      ? lastFeatureMap.uncertainty
      : lastFeatureMap.probabilities?.[mode];
    const target = lastAnalysisImageObj || _getBoardImageObject();
    if (!values || !target) return;

    const palette = {
      copper: [255, 45, 170],
      silkscreen: [45, 220, 255],
      uncertainty: [255, 196, 45],
    }[mode] || [255, 255, 255];
    const mapCanvas = document.createElement('canvas');
    mapCanvas.width = lastFeatureMap.width;
    mapCanvas.height = lastFeatureMap.height;
    const context = mapCanvas.getContext('2d');
    const pixels = context.createImageData(mapCanvas.width, mapCanvas.height);
    const displayFloor = mode === 'uncertainty'
      ? Math.min(0.98, _mapPercentile(values, 0.99, 0.9))
      : 0.12;
    for (let i = 0; i < values.length; i++) {
      const rawStrength = Number(values[i]) || 0;
      const strength = Math.max(0, Math.min(1, rawStrength > 1 ? rawStrength / 255 : rawStrength));
      const offset = i * 4;
      pixels.data[offset] = palette[0];
      pixels.data[offset + 1] = palette[1];
      pixels.data[offset + 2] = palette[2];
      pixels.data[offset + 3] = strength <= displayFloor
        ? 0
        : Math.round((strength - displayFloor) / (1 - displayFloor) * 205);
    }
    context.putImageData(pixels, 0, 0);

    const overlay = new fabric.Image(mapCanvas, {
      left: target.left || 0,
      top: target.top || 0,
      scaleX: (target.scaleX || 1) * ((target.width || mapCanvas.width) / mapCanvas.width),
      scaleY: (target.scaleY || 1) * ((target.height || mapCanvas.height) / mapCanvas.height),
      angle: target.angle || 0,
      flipX: !!target.flipX,
      flipY: !!target.flipY,
      originX: target.originX || 'left',
      originY: target.originY || 'top',
      selectable: false,
      evented: false,
      opacity: 0.72,
    });
    overlay._isAnalysisMap = true;
    overlay.pcb = { t: 'analysis-map', layer: normalizeAnalysisSide(target.pcb?.side) };
    canvasInst.add(overlay);
    const targetIndex = canvasInst.getObjects().indexOf(target);
    if (targetIndex >= 0) canvasInst.moveTo(overlay, targetIndex + 1);
    canvasInst.requestRenderAll();
  }

  function _mapPercentile(values, percentile, minimum) {
    const histogram = new Uint32Array(256);
    const stride = Math.max(1, Math.floor(values.length / 250000));
    let samples = 0;
    for (let i = 0; i < values.length; i += stride) {
      const value = Math.max(0, Math.min(255, Math.round(Number(values[i]) || 0)));
      if (!value) continue;
      histogram[value]++;
      samples++;
    }
    if (!samples) return minimum;
    const target = Math.ceil(samples * percentile);
    let seen = 0;
    for (let value = 0; value < histogram.length; value++) {
      seen += histogram[value];
      if (seen >= target) return Math.max(minimum, value / 255);
    }
    return minimum;
  }

  async function _sendAiChat() {
    if (!board) { showToast('Load a board image first', 'warning'); return; }
    const promptEl = document.getElementById('ai-prompt');
    const sendBtn = document.getElementById('btn-ai-send');
    const prompt = promptEl?.value?.trim();
    if (!prompt) return;
    if (!aiValidation?.ok) {
      showToast('Validate the local model connection first', 'warning');
      _appendAiMessage('system', 'Validate the endpoint/model before sending an image.');
      return;
    }

    const imgObj = _getBoardImageObject();
    if (!imgObj) {
      showToast(`No ${_getSelectedImageSide()} image loaded for AI analysis`, 'warning');
      return;
    }

    _appendAiMessage('user', prompt);
    if (promptEl) promptEl.value = '';
    if (sendBtn) { sendBtn.disabled = true; sendBtn.textContent = 'Analyzing...'; }
    const visionModelName = document.getElementById('ai-model')?.value?.trim() || 'vision model';
    _appendAiMessage('system', `Sending ${imgObj.pcb?.side || 'selected'} image to ${visionModelName}...`);

    try {
      const analysisImage = await _prepareImageForAnalysis(imgObj);
      const side = imgObj.pcb?.side || _getSelectedImageSide();
      const transformNote = `Selected side: ${side}. Canvas transform: flipX=${!!imgObj.flipX}, flipY=${!!imgObj.flipY}, scaleX=${imgObj.scaleX || 1}, scaleY=${imgObj.scaleY || 1}.`;
      const visionMessages = [
        {
          role: 'system',
          content: 'You are a PCB vision analyzer. Inspect the image only. Return concise, factual observations about copper, silkscreen, vias, pads, orientation, and uncertainty. Do not invent circuit function.',
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: `${transformNote}\n\nAnalyze the PCB image for this user request:\n${prompt}` },
            { type: 'image_url', image_url: { url: analysisImage.dataUrl } },
          ],
        },
      ];

      const visionReply = await _callAiChat({
        model: visionModelName,
        messages: visionMessages,
        stage: 'vision',
      });

      const chatModel = document.getElementById('ai-chat-model')?.value?.trim();
      const visionModel = visionModelName;
      let reply = visionReply;
      if (chatModel && chatModel !== visionModel) {
        _appendAiMessage('system', `Vision analysis complete. Asking ${chatModel} to compose the response...`);
        reply = await _callAiChat({
          model: chatModel,
          messages: [
            {
              role: 'system',
              content: 'You are a PCB reverse-engineering assistant embedded in PCB Mapper. Use the vision model analysis as evidence. Be concise, practical, and honest about uncertainty.',
            },
            ...aiChatMessages.slice(-8),
            {
              role: 'user',
              content: `User request:\n${prompt}\n\nVision model analysis:\n${visionReply}\n\nWrite the final answer for the user. Mention if the vision model was uncertain.`,
            },
          ],
          stage: 'chat',
        });
      }

      aiChatMessages.push({ role: 'user', content: prompt });
      aiChatMessages.push({ role: 'assistant', content: reply });
      _appendAiMessage('assistant', reply);
    } catch (err) {
      _appendAiMessage('assistant', `I could not reach the local model: ${err.message}`);
      showToast('Local AI request failed', 'error');
    } finally {
      if (sendBtn) { sendBtn.disabled = false; sendBtn.textContent = 'Ask Local Model'; }
    }
  }

  async function _callAiChat({ model, messages, stage, jsonMode = false, maxTokens = null }) {
    const controller = new AbortController();
    const timeoutMs = stage === 'vision' || stage === 'analysis' ? 190000 : 120000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch('/api/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          messages,
          purpose: stage === 'json repair' ? 'repair' : stage === 'chat' ? 'chat' : 'vision',
          temperature: jsonMode ? 0.1 : 0.2,
          max_tokens: maxTokens || (jsonMode ? 4096 : 1400),
          response_format: jsonMode ? { type: 'json_object' } : null,
          chat_template_kwargs: jsonMode ? { enable_thinking: false } : null,
        }),
        signal: controller.signal,
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error?.message || json.error || `HTTP ${res.status}`);
      return _extractAiResponseText(json);
    } catch (err) {
      if (err.name === 'AbortError') throw new Error(`${stage || 'model'} request timed out after ${Math.round(timeoutMs / 1000)} seconds`);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async function _callSam2(image, prompts) {
    const controller = new AbortController();
    const timeoutMs = 130000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch('/api/sam2/segment', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image, prompts }),
        signal: controller.signal,
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error?.message || data.error || `HTTP ${response.status}`);
      return data;
    } catch (error) {
      if (error.name === 'AbortError') throw new Error(`Board segmentation timed out after ${Math.round(timeoutMs / 1000)} seconds`);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async function _callSam2Batched(image, prompts, onProgress, batchSize = 96) {
    const batches = [];
    for (let index = 0; index < prompts.length; index += batchSize) batches.push(prompts.slice(index, index + batchSize));
    const masks = [];
    const timing = [];
    for (let index = 0; index < batches.length; index++) {
      onProgress?.({ completed: index, batches: batches.length, prompts: prompts.length, masks: masks.length });
      const response = await _callSam2(image, batches[index]);
      masks.push(...(response.masks || response.results || response.segments || []));
      if (response.timing) timing.push(response.timing);
      onProgress?.({ completed: index + 1, batches: batches.length, prompts: prompts.length, masks: masks.length });
    }
    return { masks, timing };
  }

  function _extractAiResponseText(response) {
    const choice = response?.choices?.[0] || {};
    const message = choice.message || {};
    const candidates = [
      message.content,
      choice.text,
      response?.output_text,
      response?.response,
      message.reasoning_content,
      message.reasoning,
      message.thinking,
    ];

    for (const candidate of candidates) {
      const text = _aiTextValue(candidate);
      if (text) return text;
    }

    const toolArgs = (message.tool_calls || [])
      .map(call => call?.function?.arguments)
      .filter(value => typeof value === 'string' && value.trim())
      .join('\n');
    if (toolArgs) return toolArgs;

    const finishReason = choice.finish_reason || response?.finish_reason || 'unknown';
    if (finishReason === 'length') {
      throw new Error('The model used its output budget before returning JSON. Reduce requested geometry or use the dedicated segmentation service.');
    }
    const messageFields = Object.keys(message).filter(key => key !== 'role').join(', ') || 'none';
    throw new Error(`The model finished without response text (finish reason: ${finishReason}; message fields: ${messageFields}).`);
  }

  function _aiTextValue(value) {
    if (typeof value === 'string') return value.trim();
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      if (typeof value.text === 'string') return value.text.trim();
      if (typeof value.content === 'string') return value.content.trim();
      if (typeof value.text?.value === 'string') return value.text.value.trim();
    }
    if (!Array.isArray(value)) return '';
    return value.map(block => {
      if (typeof block === 'string') return block;
      if (typeof block?.text === 'string') return block.text;
      if (typeof block?.content === 'string') return block.content;
      if (typeof block?.text?.value === 'string') return block.text.value;
      return '';
    }).filter(Boolean).join('\n').trim();
  }

  async function _validateAiConnection({ silent = false } = {}) {
    const btn = document.getElementById('btn-ai-validate');
    _setAiValidated(false, 'Checking analysis engine...', 'warn');
    if (btn) { btn.disabled = true; btn.textContent = 'Checking...'; }
    try {
      const response = await fetch('/api/analysis/status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const status = await response.json().catch(() => ({}));
      if (!response.ok || !status.ok) {
        const reason = status.error || status.model?.error || status.segmentation?.error || `HTTP ${response.status}`;
        throw new Error(reason);
      }
      aiValidation = status;
      const engine = [status.segmentation?.model, status.segmentation?.device].filter(Boolean).join(' on ');
      _setAiValidated(true, `Analysis engine ready${engine ? `: ${engine}` : ''}.`, 'ok');
      if (!silent) showToast('Analysis engine ready', 'success');
      return true;
    } catch (err) {
      aiValidation = null;
      _setAiValidated(false, err.message, 'err');
      if (!silent) showToast('Analysis engine unavailable', 'error');
      return false;
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Check Again'; }
    }
  }

  async function _validateOneAiModel(model, label) {
    const res = await fetch('/api/ai/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseUrl: document.getElementById('ai-base-url')?.value,
        apiKey: document.getElementById('ai-key')?.value,
        model,
      }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.ok) throw new Error(json.error?.message || json.error || `HTTP ${res.status}`);
    if (!json.modelFound) {
      const names = (json.models || []).slice(0, 8).map(m => m.id || m.name).filter(Boolean).join(', ');
      throw new Error(`${label} was not found. Available: ${names || 'none reported'}`);
    }
    return json;
  }

  // Gerber preview
  window.doGerberPreview = () => {
    if (!board) return;
    syncPositions();
    openGerberPreview(board);
  };
  document.getElementById('gp-close')?.addEventListener('click', () => closeGerberPreview());
  document.getElementById('gp-export')?.addEventListener('click', () => window.doExportGerber?.());

  window.doOpen3D = () => {
    if (!board) return;
    syncPositions();
    open3DViewer(board);
  };

  // ── Component/Pour modal window globals ────────────────────────────────────
  window.cancelNewBoard = () => {
    document.getElementById('new-board-modal').style.display = 'none';
  };
  window.confirmNewBoard = () => {
    const name = document.getElementById('nb-name')?.value?.trim() || 'Untitled';
    const w = parseFloat(document.getElementById('nb-width')?.value) || 0;
    const h = parseFloat(document.getElementById('nb-height')?.value) || 0;
    document.getElementById('new-board-modal').style.display = 'none';
    board = createBoard(name, w, h);
    projectName = _slugify(name) + '_' + Date.now();
    _hideElement('landing');
    _initCanvasForBoard(board);
    showToast(`Board "${name}" created`, 'success');
    _saveToServer();
  };
  window.cancelComp = () => {
    document.getElementById('comp-modal').style.display = 'none';
  };
  window.confirmComp = () => {
    const label = document.getElementById('cm-label')?.value || 'U?';
    const type = document.getElementById('cm-type')?.value || 'ic';
    const pins = parseInt(document.getElementById('cm-pins')?.value) || 2;
    const val = document.getElementById('cm-val')?.value || '';
    document.getElementById('comp-modal').style.display = 'none';
    if (canvasReady) confirmComponent(label, type, pins, val);
  };
  window.cancelPour = () => {
    document.getElementById('pour-modal').style.display = 'none';
  };
  window.confirmPour = () => {
    const label = document.getElementById('pm-label')?.value || 'Pour';
    const netType = document.getElementById('pm-type')?.value || 'ground';
    const color = document.getElementById('pm-color')?.value || '#888888';
    const opacity = parseInt(document.getElementById('pm-opacity')?.value) || 25;
    document.getElementById('pour-modal').style.display = 'none';
    if (canvasReady) confirmPour(label, netType, color, opacity / 100);
  };
  window.pourTypeChanged = () => {
    const netColors = { power: '#ff4444', ground: '#888888', signal: '#4488ff', other: '#44cc44' };
    const t = document.getElementById('pm-type')?.value;
    const colorEl = document.getElementById('pm-color');
    if (colorEl && netColors[t]) colorEl.value = netColors[t];
  };

  // ── Load file handler from topbar ──────────────────────────────────────────
  document.getElementById('load-f')?.addEventListener('change', async e => {
    const f = e.target.files[0];
    if (f) await _openSelectedFile(f);
    e.target.value = '';
  });

  // ── File loader from landing ──────────────────────────────────────────────
  document.getElementById('file-load-landing')?.addEventListener('change', async e => {
    const f = e.target.files[0];
    if (f) await _openSelectedFile(f);
    e.target.value = '';
  });

  // ── Layer selector ────────────────────────────────────────────────────────
  document.getElementById('layer-select')?.addEventListener('change', e => {
    if (canvasReady) setLayer(e.target.value);
    _syncAnalysisSideFromLayer(e.target.value);
  });

  // ── Landing buttons ───────────────────────────────────────────────────────
  document.getElementById('btn-new-board')?.addEventListener('click', () => {
    document.getElementById('new-board-modal').style.display = 'flex';
    setTimeout(() => document.getElementById('nb-name')?.focus(), 100);
  });
  document.getElementById('btn-open-file')?.addEventListener('click', () => {
    document.getElementById('file-load-landing')?.click();
  });

  // ── Opacity display ───────────────────────────────────────────────────────
  document.getElementById('pm-opacity')?.addEventListener('input', () => {
    const el = document.getElementById('pm-opval');
    if (el) el.textContent = document.getElementById('pm-opacity').value + '%';
  });

  // ── Menu bar actions ──────────────────────────────────────────────────────
  document.querySelectorAll('.menu-action').forEach(item => {
    item.addEventListener('click', (e) => {
      e.stopPropagation();
      // Close all menus
      document.querySelectorAll('.menu-item').forEach(m => m.classList.remove('open'));
      const action = item.dataset.action;
      switch (action) {
        case 'new': document.getElementById('new-board-modal').style.display = 'flex'; break;
        case 'open': document.getElementById('load-f')?.click() || document.getElementById('file-load-landing')?.click(); break;
        case 'save': _saveToServer(); break;
        case 'saveas': _saveAsFile(); break;
        case 'import-top': document.getElementById('img-top')?.click(); break;
        case 'import-bot': document.getElementById('img-bot')?.click(); break;
        case 'home': window.goHome(); break;
        case 'undo': if (canvasReady) { undo(); _afterMutation(); } break;
        case 'redo': if (canvasReady) { redo(); _afterMutation(); } break;
        case 'delete': {
          if (!canvasReady) break;
          const c = getCanvasInstance();
          c?.getActiveObjects().forEach(o => { if (o.pcb?.id) deleteById(o.pcb.id); });
          c?.discardActiveObject(); c?.requestRenderAll(); _afterMutation();
          break;
        }
        case 'selectall': {
          const c = getCanvasInstance();
          if (!c) break;
          c.discardActiveObject();
          const objs = c.getObjects().filter(o => o.selectable);
          if (objs.length) { const sel = new fabric.ActiveSelection(objs, { canvas: c }); c.setActiveObject(sel); c.requestRenderAll(); }
          break;
        }
        case 'zoomin': if (canvasReady) { setZoom(getZoom() * 1.25); setZoomDisplay(Math.round(getZoom() * 100)); } break;
        case 'zoomout': if (canvasReady) { setZoom(getZoom() * 0.8); setZoomDisplay(Math.round(getZoom() * 100)); } break;
        case 'zoomfit': if (canvasReady) { zoomToFit(); setZoomDisplay(Math.round(getZoom() * 100)); } break;
        case 'grid': window.doToggleGrid?.(); break;
        case 'snap': window.doToggleSnap?.(); break;
        case '3d': window.doOpen3D?.(); break;
        case 'gerber': window.doGerberPreview?.(); break;
        case 'bom': _exportBOM(); break;
        case 'json': {
          if (!board) break;
          syncPositions();
          _download(JSON.stringify(serialize(board), null, 2), (board.boardName || 'pcb') + '.json', 'application/json');
          showToast('JSON exported', 'success');
          break;
        }
        case 'md': window.doExportMD?.(); break;
        case 'tutorial': { const t = document.getElementById('tutorial-toast'); if (t) t.style.display = 'block'; break; }
        case 'shortcuts': document.getElementById('shortcuts-modal').style.display = 'flex'; break;
        case 'about': document.getElementById('about-modal').style.display = 'flex'; break;
      }
    });
  });

  // ── Context Menu ──────────────────────────────────────────────────────────
  const ctxMenu = document.getElementById('ctx-menu');
  let ctxTarget = null;

  // Right-click via Fabric's mouse:down (button=3) since Fabric has stopContextMenu
  const _showCtxMenu = (fabricEvent) => {
    const e = fabricEvent.e;
    e.preventDefault?.();
    if (!canvasReady) return;

    const target = fabricEvent.target;
    ctxTarget = target?.pcb || null;

    let items = '';
    if (ctxTarget) {
      items += `<div class="ctx-item" data-ctx="props">📋 Properties</div>`;
      if (['marker', 'smd', 'pin'].includes(ctxTarget.t)) {
        items += `<div class="ctx-item" data-ctx="net-from">⟋ Start Net From Here</div>`;
      }
      items += `<div class="ctx-item" data-ctx="highlight-nets">🔍 Highlight Connected Nets</div>`;
      items += `<div class="ctx-sep"></div>`;
      items += `<div class="ctx-item" data-ctx="to-front">↑ Bring to Front</div>`;
      items += `<div class="ctx-item" data-ctx="to-back">↓ Send to Back</div>`;
      items += `<div class="ctx-sep"></div>`;
      items += `<div class="ctx-item" data-ctx="delete" style="color:#e94560">🗑 Delete</div>`;
    } else {
      items += `<div class="ctx-item" data-ctx="zoom-fit">⊞ Zoom to Fit</div>`;
      items += `<div class="ctx-item" data-ctx="grid">⊞ Toggle Grid</div>`;
      items += `<div class="ctx-item" data-ctx="snap">⊞ Toggle Snap</div>`;
      items += `<div class="ctx-sep"></div>`;
      items += `<div class="ctx-item" data-ctx="paste">📋 Paste</div>`;
    }

    if (ctxMenu) {
      ctxMenu.innerHTML = items;
      ctxMenu.style.display = 'block';
      ctxMenu.style.left = e.clientX + 'px';
      ctxMenu.style.top = e.clientY + 'px';

      // Wire actions
      ctxMenu.querySelectorAll('.ctx-item').forEach(item => {
        item.addEventListener('click', () => {
          ctxMenu.style.display = 'none';
          const act = item.dataset.ctx;
          switch (act) {
            case 'props':
              if (ctxTarget) {
                const obj = getCanvasInstance()?.getObjects().find(o => o.pcb?.id === ctxTarget.id);
                if (obj) { getCanvasInstance().setActiveObject(obj); getCanvasInstance().requestRenderAll(); _renderProps(obj); }
              }
              break;
            case 'net-from':
              if (ctxTarget) startNetFrom(ctxTarget);
              break;
            case 'highlight-nets':
              if (ctxTarget && board) {
                // Find nets connected to this element
                const connNets = board.nets.filter(n => n.fromId === ctxTarget.id || n.toId === ctxTarget.id);
                if (connNets.length) highlightNet(connNets[0].id, board);
              }
              break;
            case 'to-front': {
              const obj = getCanvasInstance()?.getObjects().find(o => o.pcb?.id === ctxTarget?.id);
              if (obj) { obj.bringToFront(); getCanvasInstance().requestRenderAll(); }
              break;
            }
            case 'to-back': {
              const obj = getCanvasInstance()?.getObjects().find(o => o.pcb?.id === ctxTarget?.id);
              if (obj) { obj.sendToBack(); getCanvasInstance().requestRenderAll(); }
              break;
            }
            case 'delete':
              if (ctxTarget) { deleteById(ctxTarget.id); _afterMutation(); }
              break;
            case 'zoom-fit': zoomToFit(); setZoomDisplay(Math.round(getZoom() * 100)); break;
            case 'grid': window.doToggleGrid?.(); break;
            case 'snap': window.doToggleSnap?.(); break;
          }
        });
      });
    }
  };

  // Wire right-click context menu to canvas callbacks
  // We'll register it after canvas is created in _initCanvasForBoard

  // Close context menu on click elsewhere
  document.addEventListener('click', () => { if (ctxMenu) ctxMenu.style.display = 'none'; });
  document.addEventListener('contextmenu', (e) => {
    // Prevent default browser context menu on the canvas area
    if (e.target.closest('#canvas-wrap')) e.preventDefault();
  });

  // ── Marker type buttons ────────────────────────────────────────────────────
  document.querySelectorAll('.marker-type-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const mt = btn.dataset.mtype;
      setMarkerType(mt);
      document.querySelectorAll('.marker-type-btn').forEach(b => {
        b.classList.toggle('active', b === btn);
        b.style.borderColor = b === btn ? '#89b4fa' : '#0f3460';
        b.style.background = b === btn ? '#1a3a6e' : '#1a1a2e';
      });
    });
  });

  // ── DRC button ─────────────────────────────────────────────────────────────
  document.getElementById('btn-run-drc')?.addEventListener('click', () => _runDRC());

  // ── Board name in menu bar ────────────────────────────────────────────────
  const boardNameEl = document.getElementById('menu-board-name');
  if (boardNameEl) {
    boardNameEl.addEventListener('blur', () => {
      if (board) { board.boardName = boardNameEl.textContent.trim(); _scheduleAutoSave(); }
    });
    boardNameEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); boardNameEl.blur(); }
    });
  }

  // ── Keyboard shortcuts (global) ───────────────────────────────────────────
  document.addEventListener('keydown', (e) => {
    const tag = e.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target.isContentEditable) return;
    const ctrl = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();

    if (ctrl) {
      switch (key) {
        case 'n': e.preventDefault(); document.getElementById('new-board-modal').style.display = 'flex'; break;
        case 'o': e.preventDefault(); document.getElementById('load-f')?.click(); break;
        case 's': e.preventDefault(); _saveToServer(); showToast('Saved', 'success'); break;
        case 'z': e.preventDefault(); if (e.shiftKey) { redo(); } else { undo(); } _afterMutation(); break;
        case 'y': e.preventDefault(); redo(); _afterMutation(); break;
        case 'a': e.preventDefault(); document.querySelector('.menu-action[data-action=selectall]')?.click(); break;
        case '3': e.preventDefault(); window.doOpen3D?.(); break;
        case '0': e.preventDefault(); if (canvasReady) { zoomToFit(); setZoomDisplay(Math.round(getZoom() * 100)); } break;
        case '=': case '+': e.preventDefault(); if (canvasReady) { setZoom(getZoom() * 1.25); setZoomDisplay(Math.round(getZoom() * 100)); } break;
        case '-': e.preventDefault(); if (canvasReady) { setZoom(getZoom() * 0.8); setZoomDisplay(Math.round(getZoom() * 100)); } break;
        case 'i': e.preventDefault(); document.getElementById('img-top')?.click(); break;
        case 'f': e.preventDefault(); if (canvasReady) flipBottom(); break;
      }
      return;
    }

    // Tool shortcuts
    const toolMap = { v: 'select', h: 'pan', m: 'marker', c: 'component', d: 'smd', n: 'net', t: 'trace', p: 'pour', x: 'punchout', o: 'outline', a: 'align', u: 'measure' };
    if (toolMap[key] && canvasReady) {
      const tool = toolMap[key];
      if (tool === 'component') {
        document.querySelector('[data-tool=component]')?.click();
      } else if (tool === 'pour') {
        document.querySelector('[data-tool=pour]')?.click();
      } else {
        setTool(tool);
        document.querySelectorAll('.tool-btn').forEach(b => b.classList.toggle('active', b.dataset.tool === tool));
        document.getElementById('st-tool').textContent = tool[0].toUpperCase() + tool.slice(1);
        const mtBar = document.getElementById('marker-type-bar');
        if (mtBar) mtBar.style.display = tool === 'marker' ? 'flex' : 'none';
      }
      return;
    }

    if (key === 'g') { window.doToggleGrid?.(); return; }
    if (key === 'delete' || key === 'backspace') { document.querySelector('.menu-action[data-action=delete]')?.click(); return; }
    if (key === 'escape') {
      const modals = document.querySelectorAll('.modal-overlay');
      modals.forEach(m => m.style.display = 'none');
      const tutorial = document.getElementById('tutorial-toast');
      if (tutorial) tutorial.style.display = 'none';
    }
  });
}

// ─── Parts panel refresh ──────────────────────────────────────────────────────
function _refreshPartsPanel() {
  if (!board) return;

  // Components list
  const compList = document.getElementById('cl-comp');
  if (compList) {
    if (board.components.length === 0) {
      compList.innerHTML = '<li style="color:#555;cursor:default">No components</li>';
    } else {
      compList.innerHTML = board.components.map(c =>
        `<li data-id="${c.id}" title="${_esc(c.value || '')}">${_esc(c.label)} <span style="color:#666;font-size:10px">${c.compType}</span><span class="x">✕</span></li>`
      ).join('');
      compList.querySelectorAll('li[data-id]').forEach(li => {
        li.addEventListener('click', () => { if (canvasReady) selectItem(li.dataset.id); });
        li.querySelector('.x')?.addEventListener('click', (e) => {
          e.stopPropagation();
          if (canvasReady) { deleteById(li.dataset.id); _afterMutation(); }
        });
      });
    }
  }

  // Markers list
  const markList = document.getElementById('cl-mark');
  if (markList) {
    const markers = board.markers.filter(m => m.t !== 'pin');
    if (markers.length === 0) {
      markList.innerHTML = '<li style="color:#555;cursor:default">No markers</li>';
    } else {
      markList.innerHTML = markers.map(m => {
        const typeColor = m.t === 'smd' ? '#00ccaa' : m.markerType === 'via' ? '#ffaa00' : '#ff6600';
        return `<li data-id="${m.id}"><span style="color:${typeColor}">●</span> ${_esc(m.label)} <span style="color:#666;font-size:10px">${m.t === 'smd' ? 'SMD' : (m.markerType || '')}</span><span class="x">✕</span></li>`;
      }).join('');
      markList.querySelectorAll('li[data-id]').forEach(li => {
        li.addEventListener('click', () => { if (canvasReady) selectItem(li.dataset.id); });
        li.querySelector('.x')?.addEventListener('click', (e) => {
          e.stopPropagation();
          if (canvasReady) { deleteById(li.dataset.id); _afterMutation(); }
        });
      });
    }
  }

  // Nets list
  const netList = document.getElementById('cl-net');
  if (netList) {
    if (!board.nets.length) {
      netList.innerHTML = '<li style="color:#555;cursor:default">No connections</li>';
    } else {
      netList.innerHTML = board.nets.map(n => {
        const f = board.markers.find(m => m.id === n.fromId);
        const t = board.markers.find(m => m.id === n.toId);
        const typeColor = { power: '#ff4444', ground: '#888', signal: '#4488ff', other: '#44cc44' }[n.netType] || '#888';
        return `<li data-id="${n.id}"><span style="color:${typeColor}">━</span> ${_esc(f?.label || '?')} → ${_esc(t?.label || '?')} <span style="color:#666;font-size:10px">${n.netType}</span><span class="x">✕</span></li>`;
      }).join('');
      netList.querySelectorAll('li[data-id]').forEach(li => {
        li.addEventListener('click', () => {
          if (canvasReady && board) {
            // Toggle highlight
            netList.querySelectorAll('li').forEach(x => x.classList.remove('highlighted'));
            li.classList.add('highlighted');
            highlightNet(li.dataset.id, board);
          }
        });
        li.querySelector('.x')?.addEventListener('click', (e) => {
          e.stopPropagation();
          if (canvasReady) { clearNetHighlight(); deleteById(li.dataset.id); _afterMutation(); }
        });
      });
    }
  }

  // Traces list
  const traceList = document.getElementById('cl-trace');
  if (traceList) {
    if (!board.traces?.length) {
      traceList.innerHTML = '<li style="color:#555;cursor:default">No traces</li>';
    } else {
      traceList.innerHTML = board.traces.map((t, i) =>
        `<li data-id="${t.id}"><span style="color:#44ff88">╱</span> Trace ${i + 1} <span style="color:#666;font-size:10px">${t.points?.length || 0}pts ${t.layer}</span><span class="x">✕</span></li>`
      ).join('');
      traceList.querySelectorAll('li[data-id]').forEach(li => {
        li.addEventListener('click', () => { if (canvasReady) selectItem(li.dataset.id); });
        li.querySelector('.x')?.addEventListener('click', (e) => {
          e.stopPropagation();
          if (canvasReady) { deleteById(li.dataset.id); _afterMutation(); }
        });
      });
    }
  }

  // Pours list
  const pourList = document.getElementById('cl-pour');
  if (pourList) {
    if (!board.pours?.length) {
      pourList.innerHTML = '<li style="color:#555;cursor:default">No pours</li>';
    } else {
      pourList.innerHTML = board.pours.map(p =>
        `<li data-id="${p.id}"><span style="color:${p.color || '#888'}">⬡</span> ${_esc(p.label)} <span style="color:#666;font-size:10px">${p.netType} ${p.layer}</span><span class="x">✕</span></li>`
      ).join('');
      pourList.querySelectorAll('li[data-id]').forEach(li => {
        li.addEventListener('click', () => { if (canvasReady) selectItem(li.dataset.id); });
        li.querySelector('.x')?.addEventListener('click', (e) => {
          e.stopPropagation();
          if (canvasReady) { deleteById(li.dataset.id); _afterMutation(); }
        });
      });
    }
  }

  // Try toolbar's version too (in case it works)
  try { updatePartsPanel(board.components); } catch { /* noop */ }
}

// ─── Props panel ──────────────────────────────────────────────────────────────
function _renderProps(obj) {
  const propsEl = document.getElementById('props');
  if (!propsEl) return;
  const d = obj.pcb;
  let h = `<label>ID</label><input value="${d.id}" readonly>`;
  if (d.t === 'marker' && d.markerType !== undefined) {
    h += `<label>Marker Type</label><select onchange="window._setMarkerType('${d.id}',this.value)">
      <option value="via" ${d.markerType==='via'?'selected':''}>Via</option>
      <option value="hole" ${d.markerType==='hole'?'selected':''}>Through-Hole</option>
      <option value="testpoint" ${d.markerType==='testpoint'?'selected':''}>Test Point</option>
    </select>`;
  } else {
    h += `<label>Type</label><input value="${d.t}" readonly>`;
  }
  if (d.label !== undefined) h += `<label>Label</label><input id="prop-label" value="${_esc(d.label)}" onchange="window._setProp('${d.id}','label',this.value)">`;
  if (d.value !== undefined) h += `<label>Value/Notes</label><input value="${_esc(d.value || '')}" onchange="window._setProp('${d.id}','value',this.value)">`;
  if (d.holeSize !== undefined) {
    h += `<div class="prop-row"><label>Hole Size</label><input type="range" min="1" max="30" value="${d.holeSize}" oninput="window._setHoleSize('${d.id}',this.value);this.nextElementSibling.textContent=this.value+'px'"><span class="prop-val">${d.holeSize}px</span></div>`;
  }
  if (d.t === 'smd') {
    const pw = d.padWidth || 14, ph = d.padHeight || 8;
    h += `<div class="prop-row"><label>Pad W</label><input type="range" min="4" max="60" value="${pw}" oninput="window._setPadSize('${d.id}','w',this.value);this.nextElementSibling.textContent=this.value+'px'"><span class="prop-val">${pw}px</span></div>`;
    h += `<div class="prop-row"><label>Pad H</label><input type="range" min="4" max="60" value="${ph}" oninput="window._setPadSize('${d.id}','h',this.value);this.nextElementSibling.textContent=this.value+'px'"><span class="prop-val">${ph}px</span></div>`;
  }
  if (d.t === 'trace') {
    const w = d.width || 3;
    h += `<div class="prop-row"><label>Width</label><input type="range" min="1" max="30" value="${w}" oninput="window._setTraceWidth('${d.id}',this.value);this.nextElementSibling.textContent=this.value+'px'"><span class="prop-val">${w}px</span></div>`;
  }
  if (d.netType) {
    h += `<label>Net Type</label><select onchange="window._setProp('${d.id}','netType',this.value)">${['power','ground','signal','other'].map(t => `<option value="${t}" ${d.netType===t?'selected':''}>${t}</option>`).join('')}</select>`;
  }
  if (d.layer) {
    h += `<label>Layer</label><select onchange="window._setProp('${d.id}','layer',this.value)"><option value="top" ${d.layer==='top'?'selected':''}>Top</option><option value="bottom" ${d.layer==='bottom'?'selected':''}>Bottom</option><option value="both" ${d.layer==='both'?'selected':''}>Both</option></select>`;
  }
  // Position info
  h += `<label style="margin-top:8px;color:#555">Position</label>`;
  h += `<div style="display:flex;gap:4px;font-size:11px;color:#888"><span>X: ${Math.round(obj.left || 0)}</span><span>Y: ${Math.round(obj.top || 0)}</span></div>`;

  if (['marker','smd','pin'].includes(d.t)) {
    h += `<button style="margin-top:8px;width:100%;background:#16213e;color:#4488ff;border:1px solid #0f3460;border-radius:4px;padding:5px;cursor:pointer;font-size:11px" onclick="window._startNet('${d.id}')">⟋ Start Net From Here</button>`;
  }
  propsEl.innerHTML = h;
  switchPanelTab('props');
}

// Global property setters (called from inline onchange)
window._setProp = (id, prop, val) => {
  if (!board || !canvasReady) return;
  const canvas = getCanvasInstance();
  const obj = canvas.getObjects().find(o => o.pcb?.id === id);
  if (obj) {
    obj.pcb[prop] = val;
    if (prop === 'label') { const lbl = canvas.getObjects().find(o => o.pcb?.lf === id); if (lbl) lbl.set('text', val); }
    canvas.requestRenderAll();
  }
  const item = board.markers.find(m => m.id === id) || board.components.find(c => c.id === id) || board.nets.find(n => n.id === id) || board.traces.find(t => t.id === id);
  if (item) item[prop] = val;
  _scheduleAutoSave();
};

window._setMarkerType = (id, newType) => {
  if (!board || !canvasReady) return;
  const canvas = getCanvasInstance();
  const obj = canvas.getObjects().find(o => o.pcb?.id === id);
  if (!obj) return;
  const COLORS = { via: '#ffaa00', hole: '#ff6600', testpoint: '#00ccaa' };
  const SIZES = { via: 6, hole: 11, testpoint: 3 };
  obj.pcb.markerType = newType;
  obj.pcb.holeSize = SIZES[newType] || 6;
  obj.set({ fill: COLORS[newType] || '#ffaa00', radius: obj.pcb.holeSize });
  obj.setCoords();
  canvas.requestRenderAll();
  const item = board.markers.find(m => m.id === id);
  if (item) { item.markerType = newType; item.holeSize = obj.pcb.holeSize; }
  _scheduleAutoSave();
  // Re-render props to update the hole size slider
  _renderProps(obj);
};

window._setHoleSize = (id, val) => {
  const v = parseInt(val);
  const canvas = getCanvasInstance();
  const obj = canvas?.getObjects().find(o => o.pcb?.id === id);
  if (obj) { obj.set('radius', v); obj.pcb.holeSize = v; canvas.requestRenderAll(); }
  const m = board?.markers.find(m => m.id === id); if (m) m.holeSize = v;
  _scheduleAutoSave();
};

window._setPadSize = (id, dim, val) => {
  const v = parseInt(val);
  const canvas = getCanvasInstance();
  const obj = canvas?.getObjects().find(o => o.pcb?.id === id);
  if (obj) { if (dim === 'w') { obj.set('width', v); obj.pcb.padWidth = v; } else { obj.set('height', v); obj.pcb.padHeight = v; } canvas.requestRenderAll(); }
  const m = board?.markers.find(m => m.id === id); if (m) { if (dim === 'w') m.padWidth = v; else m.padHeight = v; }
  _scheduleAutoSave();
};

window._setTraceWidth = (id, val) => {
  const v = parseInt(val);
  const canvas = getCanvasInstance();
  const obj = canvas?.getObjects().find(o => o.pcb?.id === id);
  if (obj) { obj.set('strokeWidth', v); obj.pcb.width = v; canvas.requestRenderAll(); }
  const t = board?.traces.find(t => t.id === id); if (t) t.width = v;
  _scheduleAutoSave();
};

window._startNet = (id) => {
  const canvas = getCanvasInstance();
  const obj = canvas?.getObjects().find(o => o.pcb?.id === id);
  if (obj) startNetFrom(obj.pcb);
};

// ─── After mutation ────────────────────────────────────────────────────────────
function _afterMutation() {
  _refreshPartsPanel();
  _scheduleAutoSave();
}

// ─── Save / Load ───────────────────────────────────────────────────────────────
function _scheduleAutoSave() {
  clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(_saveToServer, 2500);
}

async function _saveToServer(skipSync = false) {
  if (!board || !projectName) return;
  if (!skipSync && canvasReady) {
    try { syncPositions(); } catch { /* canvas may not be ready */ }
  }
  setAutoSaveState('saving');
  try {
    await _apiPost(`${API}/${projectName}`, serialize(board));
    setAutoSaveState('saved');
  } catch {
    setAutoSaveState('error');
  }
}

function _saveAsFile() {
  if (!board) return;
  syncPositions();
  const json = JSON.stringify(serialize(board), null, 2);
  _download(json, (board.boardName || 'pcb') + '.json', 'application/json');
  showToast('Saved as JSON', 'success');
}

async function _loadFromFile(file) {
  let raw;
  if (file.name.endsWith('.json')) {
    raw = JSON.parse(await file.text());
    board = deserialize(raw);
    projectName = _slugify(file.name.replace(/\.[^.]+$/, '')) + '_' + Date.now();
    _initCanvasForBoard(board);
    _saveToServer(true);
    showToast('Loaded JSON', 'success');
  } else if (typeof JSZip !== 'undefined') {
    const zip = await JSZip.loadAsync(file);
    const jf = zip.file('project.json');
    if (!jf) throw new Error('No project.json found');
    raw = JSON.parse(await jf.async('text'));
    board = deserialize(raw);
    projectName = _slugify(board.boardName || 'board') + '_' + Date.now();
    _initCanvasForBoard(board);
    for (const side of ['top', 'bottom']) {
      const match = Object.keys(zip.files).find(n => n.startsWith(side + '.'));
      if (match) {
        const imgData = await zip.file(match).async('base64');
        const ext = match.split('.').pop();
        const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
        await loadBoardImage(side, `data:${mime};base64,${imgData}`);
      }
    }
    _saveToServer(true);
    showToast('Loaded .pcbm', 'success');
  } else {
    throw new Error('JSZip not available for .pcbm files');
  }
}

async function _openSelectedFile(file) {
  if (!file) return;
  _hideElement('landing');
  try {
    if (file.name.match(/\.(json|pcbm|zip)$/i)) {
      await _loadFromFile(file);
    } else if (file.type.startsWith('image/')) {
      board = createBoard(file.name.replace(/\.[^.]+$/, '') || 'New Board');
      projectName = _slugify(board.boardName || 'board') + '_' + Date.now();
      _initCanvasForBoard(board);
      await _uploadOrReadImage(file, 'top');
      await _saveToServer();
    } else {
      showToast('Unsupported file type', 'error');
    }
  } catch (err) {
    showToast('Error opening file: ' + err.message, 'error');
  }
}

async function _uploadOrReadImage(file, side) {
  if (projectName) {
    try {
      const form = new FormData();
      form.append('image', file);
      const res = await fetch(`${API}/${projectName}/images/${side}`, { method: 'POST', body: form });
      if (res.ok) {
        const { url } = await res.json();
        await loadBoardImage(side, url + '?t=' + Date.now());
        showToast(`${side} image uploaded`, 'success');
        return;
      }
    } catch { /* fall through */ }
  }
  const reader = new FileReader();
  reader.onload = async ev => { await loadBoardImage(side, ev.target.result); showToast(`${side} image loaded`, 'success'); };
  reader.readAsDataURL(file);
}

// ─── BOM export ────────────────────────────────────────────────────────────────
function _exportBOM() {
  if (!board) return;
  const rows = ['Reference,Type,Value,Layer,Pins'];
  board.components.forEach(c => {
    const pins = board.markers.filter(m => m.t === 'pin' && m.parentId === c.id).length;
    rows.push(`${c.label},${c.compType},"${c.value || ''}",${c.layer},${pins}`);
  });
  _download(rows.join('\n'), (board.boardName || 'pcb') + '-bom.csv', 'text/csv');
  showToast('BOM exported', 'success');
}

// ─── DRC ──────────────────────────────────────────────────────────────────────
function _runDRC() {
  if (!board) { showToast('No board loaded', 'warning'); return; }
  syncPositions();
  const issues = [];

  // Board dimensions
  if (!board.boardWidth || !board.boardHeight) {
    issues.push({ severity: 'warning', msg: 'Board dimensions not set' });
  }

  // Board outline
  if (!board.outline || board.outline.length < 3) {
    issues.push({ severity: 'warning', msg: 'No board outline defined' });
  }

  // Unconnected pins
  const connectedIds = new Set();
  board.nets.forEach(n => { connectedIds.add(n.fromId); connectedIds.add(n.toId); });
  const pins = board.markers.filter(m => m.t === 'pin');
  const unconnected = pins.filter(p => !connectedIds.has(p.id));
  if (unconnected.length) {
    issues.push({ severity: 'error', msg: `${unconnected.length} unconnected pin(s): ${unconnected.slice(0, 5).map(p => p.label).join(', ')}${unconnected.length > 5 ? '…' : ''}` });
  }

  // Components missing pins
  board.components.forEach(c => {
    const cPins = board.markers.filter(m => m.t === 'pin' && m.parentId === c.id);
    if (cPins.length === 0) {
      issues.push({ severity: 'warning', msg: `${c.label} has no pins placed (expected ${c.pinCount})` });
    } else if (cPins.length < c.pinCount) {
      issues.push({ severity: 'info', msg: `${c.label}: ${cPins.length}/${c.pinCount} pins placed` });
    }
  });

  // Thin traces
  const badTraces = (board.traces || []).filter(t => !t.width || t.width < 1);
  if (badTraces.length) {
    issues.push({ severity: 'warning', msg: `${badTraces.length} trace(s) below 1px width` });
  }

  // Overlapping markers
  const posMap = {};
  board.markers.forEach(m => {
    const key = `${Math.round(m.x)},${Math.round(m.y)}`;
    if (posMap[key]) { issues.push({ severity: 'warning', msg: `Overlapping: ${posMap[key].label} & ${m.label}` }); }
    posMap[key] = m;
  });

  if (!issues.length) {
    issues.push({ severity: 'pass', msg: 'All checks passed ✓' });
  }

  // Render results
  const el = document.getElementById('drc-results');
  if (el) {
    const icons = { error: '🔴', warning: '🟡', info: '🔵', pass: '🟢' };
    el.innerHTML = issues.map(i =>
      `<div style="padding:4px 0;border-bottom:1px solid #0f3460;display:flex;gap:6px;align-items:center"><span>${icons[i.severity] || '⚪'}</span><span>${_esc(i.msg)}</span></div>`
    ).join('');
  }

  const errors = issues.filter(i => i.severity === 'error').length;
  const warnings = issues.filter(i => i.severity === 'warning').length;
  showToast(`DRC: ${errors} error(s), ${warnings} warning(s)`, errors ? 'error' : warnings ? 'warning' : 'success');

  // Switch to DRC tab
  document.querySelectorAll('.ptab').forEach(x => x.classList.remove('active'));
  document.querySelectorAll('.pcontent').forEach(x => x.classList.remove('active'));
  document.querySelector('.ptab[data-tab=drc]')?.classList.add('active');
  document.getElementById('tab-drc')?.classList.add('active');
}

// ─── Local AI assistant helpers ───────────────────────────────────────────────
function _getSelectedImageSide() {
  return normalizeAnalysisSide(document.getElementById('ai-side')?.value);
}

function _showAnalysisSide(side) {
  const selected = normalizeAnalysisSide(side);
  const analysisSide = document.getElementById('ai-side');
  const layerSelect = document.getElementById('layer-select');
  if (analysisSide) analysisSide.value = selected;
  if (layerSelect) layerSelect.value = selected;
  if (canvasReady) setLayer(selected);
}

function _syncAnalysisSideFromLayer(layer) {
  const analysisSide = document.getElementById('ai-side');
  const selected = analysisSideForLayer(layer, analysisSide?.value);
  if (analysisSide) analysisSide.value = selected;
  return selected;
}

function _getBoardImageObject(side = _getSelectedImageSide()) {
  const canvasInst = getCanvasInstance();
  if (!canvasInst) return null;
  return canvasInst.getObjects().find(o => o.type === 'image' && o.pcb?.t === 'img' && o.pcb.side === side) || null;
}

function _featureCalibrationDefaults() {
  return {
    copperColor: '#8b075f', copperAuto: true,
    silkscreenColor: '#ffffff', silkscreenAuto: true,
    substrateColor: '#1a001f', substrateAuto: true,
    colorTolerance: 30,
  };
}

function _readFeatureCalibration() {
  try {
    const saved = JSON.parse(localStorage.getItem(FEATURE_CALIBRATION_KEY) || '{}');
    return { ..._featureCalibrationDefaults(), ...saved };
  } catch {
    return _featureCalibrationDefaults();
  }
}

function _loadFeatureCalibrationUi() {
  const settings = _readFeatureCalibration();
  for (const kind of ['copper', 'silkscreen', 'substrate']) {
    const color = document.getElementById(`feature-${kind}-color`);
    const auto = document.getElementById(`feature-${kind}-auto`);
    if (color) color.value = settings[`${kind}Color`];
    if (auto) auto.checked = settings[`${kind}Auto`];
    if (color) color.disabled = !!auto?.checked;
  }
  const tolerance = document.getElementById('feature-color-tolerance');
  if (tolerance) tolerance.value = settings.colorTolerance;
  const output = document.getElementById('feature-color-tolerance-value');
  if (output) output.textContent = settings.colorTolerance;
}

function _saveFeatureCalibrationUi() {
  const settings = _featureCalibrationDefaults();
  for (const kind of ['copper', 'silkscreen', 'substrate']) {
    const color = document.getElementById(`feature-${kind}-color`);
    const auto = document.getElementById(`feature-${kind}-auto`);
    settings[`${kind}Color`] = color?.value || settings[`${kind}Color`];
    settings[`${kind}Auto`] = auto?.checked !== false;
    if (color) color.disabled = settings[`${kind}Auto`];
  }
  settings.colorTolerance = Math.max(6, Math.min(80, Number(document.getElementById('feature-color-tolerance')?.value) || 30));
  localStorage.setItem(FEATURE_CALIBRATION_KEY, JSON.stringify(settings));
  const output = document.getElementById('feature-color-tolerance-value');
  if (output) output.textContent = settings.colorTolerance;
}

function _featureCandidateOptions() {
  const settings = _readFeatureCalibration();
  return {
    copperColor: settings.copperAuto ? null : settings.copperColor,
    silkscreenColor: settings.silkscreenAuto ? null : settings.silkscreenColor,
    substrateColor: settings.substrateAuto ? null : settings.substrateColor,
    colorTolerance: settings.colorTolerance,
  };
}

function _beginFeatureColorSample(kind) {
  if (!canvasReady) {
    showToast('Load a board image before sampling a color', 'warning');
    return;
  }
  const canvasInst = getCanvasInstance();
  const imgObj = _getBoardImageObject();
  const imgEl = imgObj?.getElement?.();
  if (!canvasInst || !imgObj || !imgEl) {
    showToast(`No ${_getSelectedImageSide()} image is loaded`, 'warning');
    return;
  }
  setTool('select');
  const priorCursor = canvasInst.defaultCursor;
  canvasInst.defaultCursor = 'crosshair';
  showToast(`Click the ${kind === 'substrate' ? 'board' : kind} color in the image`, 'info');
  canvasInst.once('mouse:down', event => {
    canvasInst.defaultCursor = priorCursor;
    const pointer = canvasInst.getPointer(event.e);
    const inverse = fabric.util.invertTransform(imgObj.calcTransformMatrix());
    const local = fabric.util.transformPoint(new fabric.Point(pointer.x, pointer.y), inverse);
    const width = imgEl.naturalWidth || imgEl.width;
    const height = imgEl.naturalHeight || imgEl.height;
    const x = Math.round(local.x + width / 2);
    const y = Math.round(local.y + height / 2);
    if (x < 0 || y < 0 || x >= width || y >= height) {
      showToast('That point was outside the board image', 'warning');
      return;
    }
    const sampleCanvas = document.createElement('canvas');
    sampleCanvas.width = width;
    sampleCanvas.height = height;
    const context = sampleCanvas.getContext('2d', { willReadFrequently: true });
    context.drawImage(imgEl, 0, 0, width, height);
    const minX = Math.max(0, x - 2);
    const minY = Math.max(0, y - 2);
    const sampleWidth = Math.min(5, width - minX);
    const sampleHeight = Math.min(5, height - minY);
    const pixels = context.getImageData(minX, minY, sampleWidth, sampleHeight).data;
    let r = 0, g = 0, b = 0, count = 0;
    for (let index = 0; index < pixels.length; index += 4) {
      if (pixels[index + 3] < 32) continue;
      r += pixels[index]; g += pixels[index + 1]; b += pixels[index + 2]; count++;
    }
    if (!count) {
      showToast('No opaque color was found at that point', 'warning');
      return;
    }
    const hex = `#${[r, g, b].map(value => Math.round(value / count).toString(16).padStart(2, '0')).join('')}`;
    const colorInput = document.getElementById(`feature-${kind}-color`);
    const autoInput = document.getElementById(`feature-${kind}-auto`);
    if (colorInput) colorInput.value = hex;
    if (autoInput) autoInput.checked = false;
    _saveFeatureCalibrationUi();
    showToast(`${kind === 'substrate' ? 'Board' : kind[0].toUpperCase() + kind.slice(1)} color set to ${hex}`, 'success');
  });
}

function _prepareImageForAnalysis(imgObj, maxDim = 1024) {
  return new Promise((resolve, reject) => {
    const imgEl = imgObj?.getElement?.();
    if (!imgEl) {
      reject(new Error('Could not access selected image'));
      return;
    }

    const srcW = imgEl.naturalWidth || imgEl.width;
    const srcH = imgEl.naturalHeight || imgEl.height;
    if (!srcW || !srcH) {
      reject(new Error('Selected image has no readable dimensions'));
      return;
    }

    const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
    const outW = Math.max(1, Math.round(srcW * scale));
    const outH = Math.max(1, Math.round(srcH * scale));
    const c = document.createElement('canvas');
    c.width = outW;
    c.height = outH;
    const ctx = c.getContext('2d');
    ctx.save();
    if (imgObj.flipX || imgObj.flipY) {
      ctx.translate(imgObj.flipX ? outW : 0, imgObj.flipY ? outH : 0);
      ctx.scale(imgObj.flipX ? -1 : 1, imgObj.flipY ? -1 : 1);
    }
    ctx.drawImage(imgEl, 0, 0, outW, outH);
    ctx.restore();
    resolve({
      dataUrl: c.toDataURL('image/png'),
      canvas: c,
      width: outW,
      height: outH,
      originalWidth: srcW,
      originalHeight: srcH,
      format: 'PNG',
    });
  });
}

function _appendAiMessage(role, text) {
  const chat = document.getElementById('ai-chat');
  if (!chat) return;
  const msg = document.createElement('div');
  msg.className = `ai-msg ${role}`;
  msg.textContent = text;
  chat.appendChild(msg);
  chat.scrollTop = chat.scrollHeight;
}

function _setAiValidated(ok, message, tone = 'warn') {
  const sendBtn = document.getElementById('btn-ai-send');
  const status = document.getElementById('ai-status');
  if (sendBtn) sendBtn.disabled = !ok;
  if (status) {
    status.textContent = message;
    status.className = `ai-status ${tone}`;
  }
  if (!ok) {
    // Keep the last successful result from being reused after settings change.
    const currentStatus = message || '';
    if (!/Checking analysis engine/i.test(currentStatus)) aiValidation = null;
  }
}

// ─── Landing page ─────────────────────────────────────────────────────────────
function _showLanding() {
  const landing = document.getElementById('landing');
  if (landing) landing.style.display = 'flex';
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function _hideElement(id) {
  const el = document.getElementById(id);
  if (el) el.style.display = 'none';
}

function _slugify(str) {
  return str.replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
}

function _esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function _num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function _download(text, filename, type = 'text/plain') {
  const blob = new Blob([text], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
}

async function _loadPersistedProjectImages(path) {
  const projectPath = encodeURIComponent(path);
  for (const side of ['top', 'bottom']) {
    const url = `${API}/${projectPath}/images/${side}`;
    try {
      const response = await fetch(url, { method: 'HEAD', cache: 'no-store' });
      if (response.ok) await loadBoardImage(side, `${url}?t=${Date.now()}`);
    } catch {
      // A missing side is valid for single-sided projects.
    }
  }
}

async function _apiGet(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function _apiPost(url, data) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
