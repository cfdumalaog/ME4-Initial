const $ = (selector) => document.querySelector(selector);
let lastAnswer = '';
let history = [];
let recognition = null;
let voiceMode = true;
let recognitionRestart = false;
let speakingAudio = null;
let micStream = null;
let meterContext = null;
let micAnalyser = null;
let speechAnalyser = null;
let meterFrame = null;
const VAD_SILENCE_MS = 720;
const VAD_MIN_LEVEL = 0.045;
let vadActive = false;
let vadLastActiveAt = 0;
let vadAwaitingTranscript = false;
let vadFinalParts = [];
let vadInterim = '';

function addMessage(role, text, sources = []) {
  const row = document.createElement('div');
  row.className = `message ${role}`;
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.textContent = text;
  row.appendChild(bubble);
  if (sources.length) {
    const sourceRow = document.createElement('div');
    sourceRow.className = 'sources';
    for (const source of sources) {
      const tag = document.createElement('span');
      tag.className = 'source';
      tag.textContent = source;
      sourceRow.appendChild(tag);
    }
    bubble.appendChild(sourceRow);
  }
  $('#messages').appendChild(row);
  $('#messages').scrollTop = $('#messages').scrollHeight;
}

async function request(url, options) {
  const response = await fetch(url, options);
  const data = response.headers.get('content-type')?.includes('application/json') ? await response.json() : await response.blob();
  if (!response.ok) throw new Error(data?.error || `Request failed (${response.status})`);
  return data;
}

function setVoiceState(state, hint = '') {
  const stage = $('#voice-stage');
  stage.dataset.state = state.toLowerCase();
  $('#voice-state').textContent = state.toUpperCase();
  $('#voice-hint').textContent = hint;
  $('#status').textContent = hint || state;
  $('#status').classList.toggle('ok', ['listening', 'speaking', 'ready'].includes(state.toLowerCase()));
}

function buildReactorMarks() {
  const ticks = $('#reactor-ticks');
  const spikes = $('#voice-spikes');
  if (!ticks || !spikes || ticks.childElementCount || spikes.childElementCount) return;
  for (let i = 0; i < 72; i += 1) {
    const tick = document.createElement('span');
    tick.className = `tick${i % 3 === 0 ? ' major' : ''}`;
    tick.style.setProperty('--i', i);
    ticks.appendChild(tick);
  }
  for (let i = 0; i < 60; i += 1) {
    const spike = document.createElement('span');
    spike.style.setProperty('--i', i);
    spikes.appendChild(spike);
  }
}

function readAudioLevel(analyser) {
  if (!analyser) return 0;
  const values = new Uint8Array(analyser.fftSize);
  analyser.getByteTimeDomainData(values);
  let sum = 0;
  for (const value of values) {
    const centered = (value - 128) / 128;
    sum += centered * centered;
  }
  return Math.min(1, Math.sqrt(sum / values.length) * 2.8);
}

function pendingVoiceText() {
  return [...vadFinalParts, vadInterim].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
}

function flushVoiceUtterance() {
  const message = pendingVoiceText();
  if (!message) {
    // SpeechRecognition can deliver its final transcript a little after the
    // audio has gone quiet. Keep the VAD decision open for that transcript.
    vadAwaitingTranscript = true;
    return;
  }
  vadFinalParts = [];
  vadInterim = '';
  vadAwaitingTranscript = false;
  $('#live-caption').textContent = `${message} · sending`;
  ask(message, 'voice');
}

function updateVad(level) {
  if (!voiceMode || !micAnalyser) return;
  const now = performance.now();
  const speaking = level >= VAD_MIN_LEVEL;
  if (speaking) {
    vadActive = true;
    vadLastActiveAt = now;
    vadAwaitingTranscript = false;
    if (speakingAudio || window.speechSynthesis?.speaking) stopSpeech();
    return;
  }
  if (vadActive && now - vadLastActiveAt >= VAD_SILENCE_MS) {
    vadActive = false;
    flushVoiceUtterance();
  }
}

function stopSpeech() {
  if (speakingAudio) {
    speakingAudio.pause();
    speakingAudio.src = '';
    speakingAudio = null;
  }
  if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  speechAnalyser = null;
  if (voiceMode) setVoiceState('listening', 'VAD listening - pause to send automatically');
}

function updateMeter() {
  const micLevel = readAudioLevel(micAnalyser);
  const speechLevel = readAudioLevel(speechAnalyser);
  const level = speechAnalyser ? speechLevel : micLevel;
  if (micAnalyser || speechAnalyser) {
    $('#voice-orb').style.setProperty('--voice-level', level.toFixed(3));
  }
  updateVad(micLevel);
  meterFrame = requestAnimationFrame(updateMeter);
}

async function startMicMeter() {
  if (micAnalyser || !navigator.mediaDevices?.getUserMedia) return;
  try {
    micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    meterContext = new AudioContext();
    micAnalyser = meterContext.createAnalyser();
    micAnalyser.fftSize = 256;
    meterContext.createMediaStreamSource(micStream).connect(micAnalyser);
    if (!meterFrame) meterFrame = requestAnimationFrame(updateMeter);
  } catch {
    $('#voice-hint').textContent = 'Microphone permission is needed for always-on mode';
  }
}

function attachSpeechMeter(audio) {
  try {
    if (!meterContext) meterContext = new AudioContext();
    speechAnalyser = meterContext.createAnalyser();
    speechAnalyser.fftSize = 256;
    const source = meterContext.createMediaElementSource(audio);
    source.connect(speechAnalyser);
    speechAnalyser.connect(meterContext.destination);
  } catch {
    speechAnalyser = null;
  }
}

async function speak(text) {
  stopSpeech();
  setVoiceState('speaking', 'Speaking - talk over me to interrupt');
  try {
    const response = await fetch('/api/voice/speak', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
    if (response.ok && response.headers.get('content-type')?.startsWith('audio/')) {
      speakingAudio = new Audio(URL.createObjectURL(await response.blob()));
      attachSpeechMeter(speakingAudio);
      speakingAudio.onended = () => { speechAnalyser = null; speakingAudio = null; if (voiceMode) setVoiceState('listening', 'VAD listening - pause to send automatically'); };
      await speakingAudio.play();
      return;
    }
  } catch { /* browser fallback */ }
  if ('speechSynthesis' in window) {
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.onend = () => { if (voiceMode) setVoiceState('listening', 'VAD listening - pause to send automatically'); };
    window.speechSynthesis.speak(utterance);
    return;
  }
  setVoiceState('listening', 'Voice output is unavailable');
}

async function ask(message, source = 'voice') {
  const clean = message.trim();
  if (!clean) return;
  if (source === 'voice') $('#live-caption').textContent = clean;
  addMessage('user', clean);
  history.push({ role: 'user', content: clean });
  setVoiceState('thinking', 'Checking the ME4 reference files...');
  try {
    const data = await request('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: clean, history, includeWeb: $('#web-search').checked }) });
    lastAnswer = data.answer;
    addMessage('assistant', data.answer, data.sources || []);
    history.push({ role: 'assistant', content: data.answer });
    if (voiceMode || source === 'voice') await speak(data.answer);
    else setVoiceState('ready', 'Ready');
  } catch (error) {
    addMessage('assistant', `I could not answer that: ${error.message}`);
    setVoiceState('listening', 'Listening');
  }
}

function startRecognition() {
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!Recognition) {
    setVoiceState('ready', 'Continuous browser speech recognition is unavailable');
    $('#voice-hint').textContent = 'Use a Chromium-based browser or type instead';
    return false;
  }
  if (recognition) return true;
  recognition = new Recognition();
  recognition.lang = 'en-US';
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.maxAlternatives = 1;
  recognition.onstart = () => setVoiceState('listening', 'VAD listening - pause to send automatically');
  recognition.onresult = (event) => {
    let interim = '';
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      const phrase = event.results[i][0].transcript.trim();
      if (event.results[i].isFinal) {
        if (phrase) vadFinalParts.push(phrase);
      } else interim += phrase;
    }
    vadInterim = interim;
    const draft = pendingVoiceText();
    if (draft) $('#live-caption').textContent = `${draft} · waiting for silence`;
    if (interim) {
      if (speakingAudio || window.speechSynthesis?.speaking) stopSpeech();
    }
    if (vadAwaitingTranscript && draft) window.setTimeout(flushVoiceUtterance, 160);
  };
  recognition.onerror = (event) => {
    if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
      voiceMode = false;
      setVoiceState('ready', 'Microphone permission was denied');
      $('#voice-toggle').textContent = 'Start voice';
    }
  };
  recognition.onend = () => {
    if (voiceMode && recognitionRestart) window.setTimeout(() => { try { recognition.start(); } catch {} }, 250);
  };
  recognitionRestart = true;
  try { recognition.start(); return true; } catch { return false; }
}

function stopRecognition() {
  recognitionRestart = false;
  try { recognition?.stop(); } catch {}
}

function toggleVoice() {
  voiceMode = !voiceMode;
  if (voiceMode) {
    $('#voice-toggle').textContent = 'Pause voice';
    $('#mic-button').textContent = 'Pause voice';
    startMicMeter();
    startRecognition();
  } else {
    stopRecognition();
    stopSpeech();
    $('#voice-toggle').textContent = 'Start voice';
    $('#mic-button').textContent = 'Start voice';
    setVoiceState('paused', 'Voice paused - text input remains available');
  }
}

async function loadHealth() {
  try {
    const health = await request('/api/health');
    $('#status').textContent = `${health.referenceFiles} reference file${health.referenceFiles === 1 ? '' : 's'} - ${health.modelConfigured ? 'model ready' : 'extractive mode'}`;
    $('#status').classList.add('ok');
  } catch (error) { $('#status').textContent = error.message; }
}

async function loadFiles() {
  const target = $('#files');
  try {
    const data = await request('/api/files');
    target.textContent = '';
    if (!data.files.length) { target.innerHTML = '<span class="muted">No files yet. Add documents to reference/.</span>'; return; }
    for (const file of data.files) { const row = document.createElement('div'); row.className = 'file'; const name = document.createElement('span'); name.textContent = file.name; const meta = document.createElement('small'); meta.textContent = file.indexed ? `${file.chunks} chunks` : 'not indexed'; row.append(name, meta); target.appendChild(row); }
  } catch (error) { target.textContent = error.message; }
}

async function loadGithub() {
  const target = $('#github');
  try {
    const data = await request('/api/github/activity'); target.textContent = '';
    if (!data.configured) { target.innerHTML = '<span class="muted">No GitHub token found in local config.</span>'; return; }
    if (!data.events.length) { target.innerHTML = `<span class="muted">${data.message || 'No recent activity.'}</span>`; return; }
    for (const event of data.events) { const row = document.createElement('div'); row.className = 'activity'; row.textContent = `${event.type.replace('Event', '')} - ${event.repo}${event.action ? ` - ${event.action}` : ''}`; target.appendChild(row); }
  } catch (error) { target.textContent = error.message; }
}

$('#chat-form').addEventListener('submit', async (event) => { event.preventDefault(); const input = $('#chat-input'); const message = input.value.trim(); if (!message) return; input.value = ''; await ask(message, 'text'); });
$('#voice-toggle').onclick = toggleVoice;
$('#mic-button').onclick = toggleVoice;
$('#speak-last').onclick = () => { if (lastAnswer) speak(lastAnswer); };
$('#computer-form').addEventListener('submit', async (event) => {
  event.preventDefault(); const command = $('#computer-input').value.trim(); if (!command) return; const result = $('#computer-result'); result.textContent = 'Planning...';
  try {
    const data = await request('/api/computer/plan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ command }) });
    result.textContent = data.action ? `Planned: ${data.action.type}${data.action.url ? ` - ${data.action.url}` : ''}` : (data.reason || 'No safe action found.');
    if (!data.action) return;
    const run = document.createElement('button'); run.className = 'button primary'; run.textContent = 'Review & run'; run.type = 'button';
    run.onclick = async () => { if (!window.confirm(`Run ${data.action.type}?`)) return; const executed = await request('/api/computer/execute', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: data.action }) }); if (executed.action.type === 'open_url') window.open(executed.action.url, '_blank', 'noopener,noreferrer'); if (executed.action.type === 'copy_text') await navigator.clipboard.writeText(executed.action.text); result.textContent = 'Completed.'; };
    result.appendChild(document.createElement('br')); result.appendChild(run);
  } catch (error) { result.textContent = error.message; }
});

$('#refresh-files').onclick = () => { loadFiles(); loadHealth(); };
$('#refresh-github').onclick = loadGithub;
window.addEventListener('beforeunload', () => { stopRecognition(); micStream?.getTracks().forEach((track) => track.stop()); if (meterFrame) cancelAnimationFrame(meterFrame); });
buildReactorMarks();
loadHealth(); loadFiles(); loadGithub(); startMicMeter(); startRecognition();
