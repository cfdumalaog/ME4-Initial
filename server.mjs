import http from 'node:http';
import fs from 'node:fs/promises';
import fssync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const DEFAULT_REFERENCE_DIR = path.join(ROOT, 'reference');
const PORT = clampInt(process.env.PORT, 4173, 1, 65535);
const HOST = process.env.HOST || '127.0.0.1';
const MAX_BODY_BYTES = 18 * 1024 * 1024;
const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024;
const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.yaml', '.yml',
  '.html', '.htm', '.xml', '.js', '.mjs', '.ts', '.tsx', '.jsx', '.py',
  '.java', '.c', '.h', '.cpp', '.hpp', '.rs', '.go', '.sh', '.ps1', '.sql',
]);
const OFFICE_EXTENSIONS = new Set(['.docx', '.pptx', '.xlsx', '.odt', '.ods', '.odp']);
const PDF_EXTENSIONS = new Set(['.pdf']);
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

let indexCache = { fingerprint: '', files: [], builtAt: 0 };
let configCache = null;

function clampInt(value, fallback, min, max) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
}

function safeResolve(base, candidate) {
  const resolvedBase = path.resolve(base);
  const resolved = path.resolve(resolvedBase, candidate);
  return resolved === resolvedBase || resolved.startsWith(`${resolvedBase}${path.sep}`) ? resolved : null;
}

function cleanText(value) {
  return String(value || '')
    .replace(/\u0000/g, ' ')
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function parseKeyValueFile(raw) {
  const entries = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([^:=]{1,120})\s*[:=]\s*(.*)$/);
    if (match) entries.push({ label: match[1].trim().toLowerCase(), value: match[2].trim() });
  }
  return entries;
}

function findEntry(entries, labels) {
  for (const label of labels) {
    const hit = entries.find((entry) => entry.label === label || entry.label.includes(label));
    if (hit?.value) return hit.value;
  }
  return '';
}

function findUrl(entries, preferredLabels = []) {
  for (const preferred of preferredLabels) {
    const hit = entries.find((entry) => entry.label.includes(preferred) && /^https?:\/\//i.test(entry.value));
    if (hit) return hit.value;
  }
  for (const entry of entries) {
    const match = entry.value.match(/https?:\/\/[^\s)]+/i);
    if (match && /(vllm|openai|api|qwen|chat|model)/i.test(`${entry.label} ${match[0]}`)) return match[0].replace(/[.,;]+$/, '');
  }
  return '';
}

function findIp(entries) {
  for (const entry of entries) {
    if (!/(ip|host|address)/i.test(entry.label)) continue;
    const match = entry.value.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/);
    if (match) return match[0];
  }
  return '';
}

async function getConfig() {
  if (configCache) return configCache;
  const secretsPath = path.resolve(ROOT, process.env.ME4_SECRETS_FILE || 'secrets.txt');
  let raw = '';
  try { raw = await fs.readFile(secretsPath, 'utf8'); } catch { /* optional */ }
  const entries = parseKeyValueFile(raw);
  const env = process.env;
  const apiKey = env.ME4_API_KEY || env.OPENAI_API_KEY || findEntry(entries, ['api key', 'key', 'token']);
  const baseCandidate = env.ME4_BASE_URL || findUrl(entries, ['qwen brain tool', 'vllm', 'openai']);
  const dgxHost = env.ME4_DGX_HOST || findIp(entries);
  const asrCandidate = env.ME4_ASR_BASE_URL || findUrl(entries, ['asr', 'port 8000']) || (dgxHost ? `http://${dgxHost}:8000` : '');
  const ttsCandidate = env.ME4_TTS_BASE_URL || findUrl(entries, ['tts', 'port 8001']) || (dgxHost ? `http://${dgxHost}:8001` : '');
  const model = env.ME4_MODEL || findEntry(entries, ['chat model', 'llm model', 'model']) || 'gpt-4o-mini';
  const githubToken = env.GITHUB_TOKEN || findEntry(entries, ['github token', 'github']);
  const asrModel = env.ME4_ASR_MODEL || findEntry(entries, ['asr model']) || 'whisper-1';
  const ttsModel = env.ME4_TTS_MODEL || findEntry(entries, ['tts model']) || 'tts-1';
  const referenceDir = path.resolve(ROOT, env.ME4_REFERENCE_DIR || 'reference');
  const baseUrl = normalizeProviderBase(baseCandidate);
  const asrBaseUrl = normalizeProviderBase(asrCandidate) || baseUrl;
  const ttsBaseUrl = normalizeProviderBase(ttsCandidate) || baseUrl;
  configCache = { apiKey, baseUrl, asrBaseUrl, ttsBaseUrl, model, asrModel, ttsModel, githubToken, referenceDir, secretsPath };
  return configCache;
}

function normalizeProviderBase(candidate) {
  if (!candidate) return '';
  try {
    const parsed = new URL(candidate);
    parsed.search = '';
    parsed.hash = '';
    parsed.pathname = parsed.pathname
      .replace(/\/(chat\/completions|responses|audio\/(transcriptions|speech))\/?$/i, '')
      .replace(/\/$/, '');
    return parsed.toString().replace(/\/$/, '');
  } catch { return ''; }
}

function providerUrl(baseUrl, endpoint) {
  if (!baseUrl) return '';
  if (/^https?:\/\//i.test(baseUrl) && /\/(v1|api)\/?$/i.test(baseUrl)) return `${baseUrl}${endpoint}`;
  return `${baseUrl}/v1${endpoint}`;
}

async function ensureReferenceDir(referenceDir) {
  await fs.mkdir(referenceDir, { recursive: true });
}

async function walkFiles(dir) {
  const result = [];
  let entries = [];
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return result; }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) result.push(...await walkFiles(full));
    else if (entry.isFile()) result.push(full);
  }
  return result;
}

async function getFingerprint(files) {
  const pieces = [];
  for (const file of files) {
    try {
      const stat = await fs.stat(file);
      pieces.push(`${file}:${stat.size}:${stat.mtimeMs}`);
    } catch { /* ignore files removed during scan */ }
  }
  return pieces.join('|');
}

async function runOptionalTextCommand(command, args) {
  try {
    const result = await execFileAsync(command, args, { maxBuffer: 12 * 1024 * 1024, windowsHide: true });
    return cleanText(result.stdout);
  } catch { return ''; }
}

async function extractOfficeText(file) {
  const ext = path.extname(file).toLowerCase();
  const members = ext === '.docx' ? ['word/document.xml']
    : ext === '.pptx' ? ['ppt/slides/slide1.xml']
      : ext === '.xlsx' ? ['xl/sharedStrings.xml'] : [];
  for (const member of members) {
    const tarText = await runOptionalTextCommand('tar', ['-xOf', file, member]);
    if (tarText) return cleanText(tarText.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
    const unzipText = await runOptionalTextCommand('unzip', ['-p', file, member]);
    if (unzipText) return cleanText(unzipText.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
  }
  return '';
}

async function extractPdfText(file) {
  const extracted = await runOptionalTextCommand('pdftotext', [file, '-']);
  if (extracted) return extracted;
  try {
    const raw = await fs.readFile(file, 'latin1');
    const literals = [...raw.matchAll(/\(([^()]{2,500})\)/g)].map((match) => match[1]);
    return cleanText(literals.join(' '));
  } catch { return ''; }
}

async function extractFileText(file) {
  const ext = path.extname(file).toLowerCase();
  try {
    const stat = await fs.stat(file);
    if (stat.size > MAX_DOCUMENT_BYTES) return '';
    if (TEXT_EXTENSIONS.has(ext)) return cleanText(await fs.readFile(file, 'utf8'));
    if (PDF_EXTENSIONS.has(ext)) return extractPdfText(file);
    if (OFFICE_EXTENSIONS.has(ext)) return extractOfficeText(file);
  } catch { /* file can disappear while indexing */ }
  return '';
}

function relativeName(referenceDir, file) {
  return path.relative(referenceDir, file).split(path.sep).join('/');
}

function chunkText(text, size = 1800) {
  if (!text) return [];
  const paragraphs = text.split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
  const chunks = [];
  let current = '';
  for (const paragraph of paragraphs) {
    if ((current + '\n\n' + paragraph).trim().length <= size) current = `${current ? `${current}\n\n` : ''}${paragraph}`;
    else {
      if (current) chunks.push(current);
      if (paragraph.length <= size) current = paragraph;
      else {
        for (let i = 0; i < paragraph.length; i += size) chunks.push(paragraph.slice(i, i + size));
        current = '';
      }
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function terms(text) {
  return new Set((String(text).toLowerCase().match(/[a-z0-9][a-z0-9_-]{1,}/g) || []).filter((term) => term.length > 2));
}

function scoreChunk(query, chunk) {
  const queryTerms = terms(query);
  const chunkTerms = terms(chunk.text);
  let score = 0;
  for (const term of queryTerms) if (chunkTerms.has(term)) score += 1 + (chunk.text.toLowerCase().split(term).length - 1) * 0.1;
  if (chunk.name.toLowerCase().split(/[/_.-]+/).some((part) => queryTerms.has(part))) score += 1.5;
  return score;
}

async function getIndex() {
  const config = await getConfig();
  await ensureReferenceDir(config.referenceDir);
  const files = await walkFiles(config.referenceDir);
  const fingerprint = await getFingerprint(files);
  if (fingerprint === indexCache.fingerprint) return indexCache;
  const indexed = [];
  for (const file of files) {
    const text = await extractFileText(file);
    const name = relativeName(config.referenceDir, file);
    const stat = await fs.stat(file).catch(() => null);
    indexed.push({ name, path: file, extension: path.extname(file).toLowerCase(), bytes: stat?.size || 0, text, chunks: chunkText(text).map((chunk) => ({ name, text: chunk })) });
  }
  indexCache = { fingerprint, files: indexed, builtAt: Date.now() };
  return indexCache;
}

function searchIndex(index, query, limit = 6) {
  return index.files.flatMap((file) => file.chunks.map((chunk) => ({ ...chunk, score: scoreChunk(query, chunk) })))
    .filter((chunk) => chunk.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

async function optionalWebSearch(query) {
  if (String(process.env.ME4_ENABLE_WEB_SEARCH).toLowerCase() !== 'true') return null;
  try {
    const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
    const response = await fetch(url, { signal: AbortSignal.timeout(7000), headers: { 'User-Agent': 'ME4-local-agent/0.1' } });
    if (!response.ok) return null;
    const data = await response.json();
    return data.AbstractText ? { text: data.AbstractText, url: data.AbstractURL || '' } : null;
  } catch { return null; }
}

function contextText(hits, web) {
  const sourceContext = hits.map((hit, i) => `[Source ${i + 1}: ${hit.name}]\n${hit.text}`).join('\n\n');
  const webContext = web ? `\n\n[Optional web result: ${web.url || 'DuckDuckGo'}]\n${web.text}` : '';
  return `${sourceContext}${webContext}`.trim();
}

function extractiveAnswer(message, hits, web) {
  if (!hits.length && !web) return 'I could not find supporting content in the reference folder. Add the supplied documents to `reference/`, or enable the configured model/web search, then try again.';
  const lines = hits.slice(0, 3).map((hit) => `From **${hit.name}**: ${hit.text.replace(/\s+/g, ' ').slice(0, 500)}`);
  if (web) lines.push(`Optional web result: ${web.text.slice(0, 600)}${web.url ? ` (${web.url})` : ''}`);
  return `I found these relevant facts for “${message}”:\n\n${lines.join('\n\n')}\n\nThis is an extractive fallback; configure an OpenAI-compatible model for a synthesized answer with citations.`;
}

async function callChatModel(message, history, hits, web) {
  const config = await getConfig();
  if (!config.apiKey || !config.baseUrl) return null;
  const endpoint = providerUrl(config.baseUrl, '/chat/completions');
  const system = 'You are the ME4 local reference agent. Answer only from the supplied reference context and clearly label optional web information. If the context does not support an answer, say so. Cite files inline as [filename]. Be concise.';
  const messages = [{ role: 'system', content: system }];
  for (const item of Array.isArray(history) ? history.slice(-8) : []) {
    if (item && (item.role === 'user' || item.role === 'assistant') && typeof item.content === 'string') messages.push({ role: item.role, content: item.content.slice(0, 6000) });
  }
  messages.push({ role: 'user', content: `Reference context:\n${contextText(hits, web) || '(No matching reference text found.)'}\n\nQuestion: ${message}` });
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify({ model: config.model, messages, temperature: 0.2, max_tokens: 700 }),
      signal: AbortSignal.timeout(45_000),
    });
    if (!response.ok) return null;
    const data = await response.json();
    const content = data?.choices?.[0]?.message?.content;
    return typeof content === 'string' && content.trim() ? content.trim() : null;
  } catch { return null; }
}

function parseJsonFromModel(value) {
  const text = String(value || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
  try { return JSON.parse(text); } catch {
    const match = text.match(/\{[\s\S]*\}/);
    try { return match ? JSON.parse(match[0]) : null; } catch { return null; }
  }
}

function safeAction(action) {
  if (!action || typeof action !== 'object') return null;
  if (action.type === 'open_url' && typeof action.url === 'string') {
    try {
      const parsed = new URL(action.url);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return { type: 'open_url', url: parsed.toString() };
    } catch { /* invalid URL */ }
  }
  if (action.type === 'copy_text' && typeof action.text === 'string') return { type: 'copy_text', text: action.text.slice(0, 10_000) };
  return null;
}

async function planComputerAction(command) {
  const config = await getConfig();
  if (config.apiKey && config.baseUrl) {
    const endpoint = providerUrl(config.baseUrl, '/chat/completions');
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
        body: JSON.stringify({
          model: config.model,
          temperature: 0,
          max_tokens: 200,
          messages: [
            { role: 'system', content: 'Return JSON only. Convert the command to one safe action: {"type":"open_url","url":"https://..."} or {"type":"copy_text","text":"..."}. Never produce shell commands, file deletion, keystrokes, credentials, or other action types. Return {"type":"none","reason":"..."} when unclear.' },
            { role: 'user', content: command.slice(0, 2000) },
          ],
        }),
        signal: AbortSignal.timeout(20_000),
      });
      if (response.ok) {
        const data = await response.json();
        const planned = parseJsonFromModel(data?.choices?.[0]?.message?.content);
        const action = safeAction(planned);
        if (action) return { action, source: 'model' };
      }
    } catch { /* use local parser */ }
  }
  const urlMatch = command.match(/\bhttps?:\/\/[^\s]+/i);
  if (urlMatch && /\b(open|visit|go|navigate|browse)\b/i.test(command)) return { action: safeAction({ type: 'open_url', url: urlMatch[0] }), source: 'local' };
  const copyMatch = command.match(/^(?:copy|clipboard)\s*[:\-]?\s*(.+)$/i);
  if (copyMatch) return { action: { type: 'copy_text', text: copyMatch[1].slice(0, 10_000) }, source: 'local' };
  return { action: null, source: 'local', reason: 'Only opening an http(s) URL or copying text is enabled in the safe computer-action demo.' };
}

async function providerAudio(pathname, body, kind) {
  const config = await getConfig();
  const baseUrl = kind === 'audio' ? config.ttsBaseUrl : config.baseUrl;
  if (!config.apiKey || !baseUrl) return null;
  try {
    const endpoint = providerUrl(baseUrl, pathname);
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(45_000),
    });
    if (!response.ok) return null;
    if (kind === 'json') return response.json();
    return { buffer: Buffer.from(await response.arrayBuffer()), contentType: response.headers.get('content-type') || 'audio/mpeg' };
  } catch { return null; }
}

async function providerTranscription(buffer, mimeType) {
  const config = await getConfig();
  if (!config.apiKey || !config.asrBaseUrl) return null;
  const endpoint = providerUrl(config.asrBaseUrl, '/audio/transcriptions');
  try {
    const form = new FormData();
    form.append('model', config.asrModel);
    form.append('file', new Blob([buffer], { type: mimeType || 'audio/webm' }), 'recording.webm');
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.apiKey}` },
      body: form,
      signal: AbortSignal.timeout(45_000),
    });
    if (!response.ok) return null;
    return response.json();
  } catch { return null; }
}

async function githubActivity() {
  const config = await getConfig();
  if (!config.githubToken) return { configured: false, events: [], message: 'No GitHub token configured.' };
  try {
    const response = await fetch('https://api.github.com/user/events?per_page=15', {
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${config.githubToken}`, 'User-Agent': 'ME4-local-agent/0.1' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return { configured: true, events: [], message: `GitHub returned HTTP ${response.status}.` };
    const data = await response.json();
    const events = Array.isArray(data) ? data.map((event) => ({
      id: event.id,
      type: event.type,
      repo: event.repo?.name || '',
      created_at: event.created_at,
      action: event.payload?.action || event.payload?.ref || '',
      commits: Array.isArray(event.payload?.commits) ? event.payload.commits.length : undefined,
    })) : [];
    return { configured: true, events };
  } catch { return { configured: true, events: [], message: 'GitHub activity could not be reached.' }; }
}

async function parseBody(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('Request body too large'), { statusCode: 413 });
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { throw Object.assign(new Error('Expected JSON request body'), { statusCode: 400 }); }
}

function json(response, status, data) {
  const body = JSON.stringify(data);
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  response.end(body);
}

async function serveStatic(response, pathname) {
  const requested = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = safeResolve(PUBLIC_DIR, requested);
  if (!file) return false;
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile()) return false;
    const data = await fs.readFile(file);
    const extension = path.extname(file).toLowerCase();
    const localAsset = pathname === '/' || ['.html', '.css', '.js'].includes(extension);
    response.writeHead(200, { 'Content-Type': MIME_TYPES[extension] || 'application/octet-stream', 'Content-Length': data.length, 'Cache-Control': localAsset ? 'no-store' : 'public, max-age=3600' });
    response.end(data);
    return true;
  } catch { return false; }
}

async function handleApi(request, response, url) {
  const config = await getConfig();
  if (request.method === 'GET' && url.pathname === '/api/health') {
    const index = await getIndex();
    return json(response, 200, { ok: true, service: 'me4-local-agent', modelConfigured: Boolean(config.apiKey && config.baseUrl), githubConfigured: Boolean(config.githubToken), referenceFiles: index.files.length, indexedTextFiles: index.files.filter((file) => file.text).length, host: HOST, port: PORT });
  }
  if (request.method === 'GET' && url.pathname === '/api/files') {
    const index = await getIndex();
    return json(response, 200, { files: index.files.map((file) => ({ name: file.name, extension: file.extension, bytes: file.bytes, indexed: Boolean(file.text), chunks: file.chunks.length })) });
  }
  if (request.method === 'GET' && url.pathname === '/api/github/activity') return json(response, 200, await githubActivity());
  if (request.method !== 'POST') return json(response, 405, { error: 'Method not allowed' });
  const body = await parseBody(request);
  if (url.pathname === '/api/chat') {
    const message = typeof body.message === 'string' ? body.message.trim().slice(0, 6000) : '';
    if (!message) return json(response, 400, { error: 'message is required' });
    const index = await getIndex();
    const hits = searchIndex(index, message);
    const web = body.includeWeb ? await optionalWebSearch(message) : null;
    const modelAnswer = await callChatModel(message, body.history, hits, web);
    return json(response, 200, { answer: modelAnswer || extractiveAnswer(message, hits, web), provider: modelAnswer ? 'configured-model' : 'extractive-fallback', sources: [...new Set(hits.map((hit) => hit.name))], web: web ? { url: web.url } : null });
  }
  if (url.pathname === '/api/computer/plan') {
    const command = typeof body.command === 'string' ? body.command.trim().slice(0, 2000) : '';
    if (!command) return json(response, 400, { error: 'command is required' });
    return json(response, 200, await planComputerAction(command));
  }
  if (url.pathname === '/api/computer/execute') {
    const action = safeAction(body.action);
    if (!action) return json(response, 400, { error: 'Unsupported or unsafe action. Use open_url or copy_text.' });
    return json(response, 200, { ok: true, action, requiresClientConfirmation: true });
  }
  if (url.pathname === '/api/voice/transcribe') {
    const audio = typeof body.audioBase64 === 'string' ? body.audioBase64 : '';
    if (!audio || audio.length > 16 * 1024 * 1024) return json(response, 400, { error: 'audioBase64 is required and must be <= 12 MB decoded.' });
    const buffer = Buffer.from(audio, 'base64');
    const result = await providerTranscription(buffer, body.mimeType || 'audio/webm');
    if (!result) return json(response, 503, { error: 'Configured provider did not return a transcription. Browser speech recognition remains available.' });
    return json(response, 200, { text: result.text || '' });
  }
  if (url.pathname === '/api/voice/speak') {
    const text = typeof body.text === 'string' ? body.text.trim().slice(0, 4000) : '';
    if (!text) return json(response, 400, { error: 'text is required' });
    const result = await providerAudio('/audio/speech', { model: config.ttsModel, voice: body.voice || 'alloy', input: text, response_format: 'mp3' }, 'audio');
    if (!result) return json(response, 503, { error: 'Configured provider did not return audio. Use browser speech synthesis instead.' });
    response.writeHead(200, { 'Content-Type': result.contentType, 'Content-Length': result.buffer.length, 'Cache-Control': 'no-store' });
    return response.end(result.buffer);
  }
  return json(response, 404, { error: 'Not found' });
}

const server = http.createServer(async (request, response) => {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self'; style-src 'self'; script-src 'self'; media-src 'self' blob:");
  try {
    const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) return await handleApi(request, response, url);
    if (request.method !== 'GET' && request.method !== 'HEAD') return json(response, 405, { error: 'Method not allowed' });
    if (await serveStatic(response, decodeURIComponent(url.pathname))) return;
    json(response, 404, { error: 'Not found' });
  } catch (error) {
    const status = error.statusCode || 500;
    json(response, status, { error: status === 500 ? 'Internal server error' : error.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`ME4 local agent listening at http://${HOST}:${PORT}`);
  console.log('Reference documents: reference/ (or ME4_REFERENCE_DIR)');
});

process.on('SIGINT', () => server.close(() => process.exit(0)));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
