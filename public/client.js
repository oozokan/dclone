(() => {
  const $ = (sel) => document.querySelector(sel);
  const roomInput = $('#roomInput');
  const joinBtn = $('#joinBtn');
  const leaveBtn = $('#leaveBtn');
  const micSelect = $('#micSelect');
  const peersEl = $('#peers');
  const muteBtn = $('#muteBtn');
  const shareBtn = $('#shareBtn');
  const screensEl = $('#screens');
  const shareAudioChk = $('#shareAudioChk');
  const shareResSel = $('#shareResSel');
  const shareFpsSel = $('#shareFpsSel');
  const musicModeChk = document.getElementById('musicModeChk');

  let clientId = Math.random().toString(36).slice(2, 10);
  let roomName = null;
  let es = null; // EventSource
  let localStream = null;
  let currentMicId = null;
  let currentBitrate = 64000; // bps
  let isMuted = false;
  let musicMode = false;
  let localScreenStream = null;
  const screenSenders = new Map(); // peerId -> RTCRtpSender (video sender)
  const screenAudioSenders = new Map(); // peerId -> RTCRtpSender (screen audio sender)
  const makingOffer = new Map(); // peerId -> boolean
  const isOfferer = (peerId) => clientId > peerId; // deterministik: büyük ID teklif başlatır
  const isPolite = (peerId) => clientId < peerId; // küçük ID daha "polite"

  // peerId -> { pc, audioEl, card, playStream }
  const peers = new Map();
 
  function getPeer(peerId) {
    let p = peers.get(peerId);
    if (!p) {
      ensurePeerAudio(peerId);
      p = peers.get(peerId);
    }
    return p;
  }

  // Helper: create audio card
  function ensurePeerAudio(peerId) {
    if (peers.has(peerId)) return peers.get(peerId).audioEl;
    const card = document.createElement('div');
    card.className = 'peer';
    const title = document.createElement('h4');
    title.textContent = `Kullanıcı: ${peerId}`;
    const audio = document.createElement('audio');
    audio.autoplay = true; audio.controls = true;
    card.appendChild(title); card.appendChild(audio);
    peersEl.appendChild(card);
    const playStream = new MediaStream();
    peers.set(peerId, { pc: null, audioEl: audio, card, playStream });
    return audio;
  }

  function removePeer(peerId) {
    const p = peers.get(peerId);
    if (p) {
      if (p.pc) { try { p.pc.close(); } catch {} }
      try {
        if (p.playStream) {
          for (const t of p.playStream.getTracks()) t.stop?.();
        }
      } catch {}
      p.card?.remove();
      peers.delete(peerId);
    }
  }

  function ensureScreenVideo(peerId) {
    let el = document.getElementById(`screen-${peerId}`);
    if (el) return el.querySelector('video');
    const card = document.createElement('div');
    card.className = 'screen';
    card.id = `screen-${peerId}`;
    const title = document.createElement('h4');
    title.textContent = `Ekran: ${peerId}`;
    const video = document.createElement('video');
    video.autoplay = true; video.playsInline = true; video.muted = true;

    // Toolbar with fullscreen button
    const toolbar = document.createElement('div');
    toolbar.className = 'toolbar';
    const fsBtn = document.createElement('button');
    fsBtn.className = 'icon-btn';
    fsBtn.title = 'Tam ekran';
    fsBtn.textContent = '⛶';
    fsBtn.addEventListener('click', () => {
      const target = card; // fullscreen the card (title + video)
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      } else {
        target.requestFullscreen?.().catch(() => {});
      }
    });
    toolbar.appendChild(fsBtn);

    // Double click to toggle fullscreen on video
    video.addEventListener('dblclick', () => {
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      else video.requestFullscreen?.().catch(() => {});
    });

    card.appendChild(title);
    card.appendChild(toolbar);
    card.appendChild(video);
    screensEl.appendChild(card);
    return video;
  }

  function removeScreen(peerId) {
    const card = document.getElementById(`screen-${peerId}`);
    if (card) card.remove();
  }

  function createPC(targetId) {
    const pc = new RTCPeerConnection({
      iceServers: [{ urls: 'stun:stun.l.google.com:19302' }]
    });

    // Add local audio track
    if (localStream) {
      const track = localStream.getAudioTracks()[0];
      if (track) {
        const sender = pc.addTrack(track, localStream);
        applyBitrate(sender);
        preferOpus(sender);
      }
    }

    // Add local screen track(s) if sharing
    if (localScreenStream) {
      const vtrack = localScreenStream.getVideoTracks()[0];
      if (vtrack) {
        const s = pc.addTrack(vtrack, localScreenStream);
        screenSenders.set(targetId, s);
      }
      const atrack = localScreenStream.getAudioTracks()[0];
      if (atrack) {
        const sA = pc.addTrack(atrack, localScreenStream);
        screenAudioSenders.set(targetId, sA);
      }
    }

    pc.onnegotiationneeded = async () => {
      try {
        makingOffer.set(targetId, true);
        await pc.setLocalDescription(await pc.createOffer());
        await sendSignal({ room: roomName, from: clientId, to: targetId, dataType: 'offer', data: pc.localDescription });
      } catch (e) {
        console.warn('negotiationneeded failed', e);
      } finally {
        makingOffer.set(targetId, false);
      }
    };

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        sendSignal({
          room: roomName,
          from: clientId,
          to: targetId,
          dataType: 'ice',
          data: e.candidate
        });
      }
    };

    pc.ontrack = (e) => {
      const thisPeerId = targetId;
      if (e.track.kind === 'video') {
        const vEl = ensureScreenVideo(thisPeerId);
        vEl.srcObject = e.streams[0];
        e.track.onended = () => removeScreen(thisPeerId);
      } else if (e.track.kind === 'audio') {
        const p = getPeer(thisPeerId);
        const audioEl = p.audioEl;
        if (!p.playStream) p.playStream = new MediaStream();
        try { p.playStream.addTrack(e.track); } catch {}
        audioEl.srcObject = p.playStream;
        e.track.onended = () => {
          try { p.playStream.removeTrack(e.track); } catch {}
        };
      }
    };

    return pc;
  }

  async function makeOffer(targetId) {
    let p = getPeer(targetId);
    const pc = p.pc ?? createPC(targetId);
    p.pc = pc;
    try {
      makingOffer.set(targetId, true);
      await pc.setLocalDescription(await pc.createOffer());
      await sendSignal({ room: roomName, from: clientId, to: targetId, dataType: 'offer', data: pc.localDescription });
    } catch (e) {
      console.warn('makeOffer failed', e);
    } finally {
      makingOffer.set(targetId, false);
    }
  }

  async function handleOffer(fromId, offer) {
    const p = getPeer(fromId);
    const pc = p.pc ?? createPC(fromId);
    p.pc = pc;
    const desc = new RTCSessionDescription(offer);
    const offerCollision = makingOffer.get(fromId) || pc.signalingState !== 'stable';
    const ignoreOffer = !isPolite(fromId) && offerCollision;
    if (ignoreOffer) return;
    await pc.setRemoteDescription(desc);
    await pc.setLocalDescription(await pc.createAnswer());
    await sendSignal({ room: roomName, from: clientId, to: fromId, dataType: 'answer', data: pc.localDescription });
  }

  async function handleAnswer(fromId, answer) {
    const p = getPeer(fromId);
    const pc = p.pc ?? createPC(fromId);
    p.pc = pc;
    await pc.setRemoteDescription(new RTCSessionDescription(answer));
  }

  async function handleIce(fromId, candidate) {
    const p = getPeer(fromId);
    const pc = p.pc ?? createPC(fromId);
    p.pc = pc;
    try { await pc.addIceCandidate(candidate); } catch {}
  }

  async function sendSignal(payload) {
    await fetch('/signal', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
    });
  }

  async function startLocal(deviceId) {
    const baseAudio = musicMode ? {
      channelCount: 2,
      sampleRate: 48000,
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false
    } : true;

    const audioConstraints = (deviceId ? { deviceId: { exact: deviceId } } : {});
    const audio = (baseAudio === true) ? (deviceId ? { deviceId: { exact: deviceId } } : true) : { ...audioConstraints, ...baseAudio };

    const constraints = { audio, video: false };
    const stream = await navigator.mediaDevices.getUserMedia(constraints);

    if (localStream) { try { localStream.getTracks().forEach(t => t.stop()); } catch {} }
    localStream = stream;

    const track = localStream.getAudioTracks()[0];
    if (track) {
      track.enabled = !isMuted;
      try { track.contentHint = musicMode ? 'music' : 'speech'; } catch {}
      if (musicMode) {
        try {
          await track.applyConstraints({
            channelCount: 2,
            sampleRate: 48000,
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false
          });
        } catch {}
      }
    }

    for (const [peerId, p] of peers) {
      if (!p.pc) continue;
      const sender = p.pc.getSenders().find(s => s.track && s.track.kind === 'audio');
      if (sender) {
        await sender.replaceTrack(track);
        applyBitrate(sender);
        preferOpus(sender);
      } else if (track) {
        const s = p.pc.addTrack(track, localStream);
        applyBitrate(s);
        preferOpus(s);
      }
    }
  }

  function preferOpus(sender) {
    try {
      const params = sender.getParameters();
      params.degradationPreference = 'maintain-framerate';
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      params.encodings[0].maxBitrate = currentBitrate;
      params.encodings[0].ptime = 20;
      params.encodings[0].dtx = false;
      sender.setParameters(params).catch(() => {});
    } catch {}
  }

  function applyBitrate(sender) {
    if (!sender) return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      params.encodings[0].maxBitrate = currentBitrate; // in bps
      sender.setParameters(params).catch(() => {});
    } catch {}
  }

  // Screen share controls
  async function startScreenShare() {
    if (localScreenStream) return;
    try {
      const wantAudio = !!(shareAudioChk && shareAudioChk.checked);
      const height = parseInt(shareResSel?.value || '720', 10);
      const fps = parseInt(shareFpsSel?.value || '30', 10);
      const constraints = {
        video: {
          frameRate: { ideal: fps },
          height: { ideal: height },
          width: height === 1080 ? { ideal: 1920 } : height === 720 ? { ideal: 1280 } : { ideal: 854 },
          displaySurface: 'monitor'
        },
        audio: wantAudio ? {
          channelCount: 2,
          sampleRate: 48000,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false
        } : false
      };
      const stream = await navigator.mediaDevices.getDisplayMedia(constraints);
      localScreenStream = stream;

      const vtrack = stream.getVideoTracks()[0];
      if (vtrack) {
        try { vtrack.contentHint = 'motion'; } catch {}
        vtrack.onended = () => stopScreenShare();
        for (const [peerId, p] of peers) {
          if (!p.pc) continue;
          const existing = screenSenders.get(peerId);
          if (existing) {
            try { await existing.replaceTrack(vtrack); } catch {}
          } else {
            const s = p.pc.addTrack(vtrack, localScreenStream);
            screenSenders.set(peerId, s);
          }
        }
      }

      // If user requested system audio and it's available, add it to each PC as separate track
      const atrack = stream.getAudioTracks()[0];
      if (!atrack && (shareAudioChk?.checked)) {
        // Show a quick tip if the user wanted audio but the browser didn't provide it
        setTimeout(() => alert('Ekran sesini göndermek için paylaşım penceresinde "Sistem sesini paylaş" seçeneğini işaretleyin.'), 0);
      }
      if (atrack) {
        try { atrack.contentHint = 'music'; } catch {}
        for (const [peerId, p] of peers) {
          if (!p.pc) continue;
          const sA = p.pc.addTrack(atrack, localScreenStream);
          screenAudioSenders.set(peerId, sA);
        }
      }

      shareBtn.textContent = '🛑 Paylaşımı Durdur';
    } catch (e) {
      console.warn('Ekran paylaşılamadı', e);
    }
  }

  function stopScreenShare() {
    if (!localScreenStream) return;
    try {
      for (const track of localScreenStream.getTracks()) track.stop();
    } catch {}
    for (const [peerId, sender] of screenSenders) {
      try {
        const p = peers.get(peerId);
        if (p?.pc && sender) p.pc.removeTrack(sender);
      } catch {}
    }
    for (const [peerId, sender] of screenAudioSenders) {
      try {
        const p = peers.get(peerId);
        if (p?.pc && sender) p.pc.removeTrack(sender);
      } catch {}
    }
    screenSenders.clear();
    screenAudioSenders.clear();
    localScreenStream = null;
    shareBtn.textContent = '🖥️ Ekran Paylaş';
  }

  async function populateMics(selectedId) {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const mics = devices.filter(d => d.kind === 'audioinput');
    micSelect.innerHTML = '';
    for (const d of mics) {
      const opt = document.createElement('option');
      opt.value = d.deviceId;
      opt.textContent = d.label || `Mikrofon (${d.deviceId.slice(0,6)}...)`;
      if (selectedId && selectedId === d.deviceId) opt.selected = true;
      micSelect.appendChild(opt);
    }
    if (!mics.length) {
      const opt = document.createElement('option');
      opt.textContent = 'Mikrofon bulunamadı';
      micSelect.appendChild(opt);
    }
  }

  async function joinRoom() {
    roomName = roomInput.value.trim() || 'genel';
    joinBtn.disabled = true;

    // ensure mic permission to populate labels
    try { await startLocal(currentMicId); } catch (e) { alert('Mikrofona erişilemedi: ' + e.message); joinBtn.disabled = false; return; }

    await populateMics(currentMicId);
    muteBtn.disabled = false;

    es = new EventSource(`/sse?room=${encodeURIComponent(roomName)}&id=${encodeURIComponent(clientId)}`);
    es.addEventListener('welcome', (ev) => {
      const payload = JSON.parse(ev.data);
      (payload.peers || []).forEach(pid => { if (isOfferer(pid)) makeOffer(pid); else getPeer(pid); });
      leaveBtn.disabled = false;
    });
    es.addEventListener('peer-joined', (ev) => {
      const { id } = JSON.parse(ev.data);
      if (id && id !== clientId) {
        if (isOfferer(id)) makeOffer(id); else getPeer(id);
      }
    });
    es.addEventListener('peer-left', (ev) => {
      const { id } = JSON.parse(ev.data);
      removePeer(id);
      removeScreen(id);
    });
    es.addEventListener('signal', async (ev) => {
      const { from, dataType, data } = JSON.parse(ev.data);
      if (from === clientId) return;
      if (dataType === 'offer') await handleOffer(from, data);
      else if (dataType === 'answer') await handleAnswer(from, data);
      else if (dataType === 'ice') await handleIce(from, data);
    });

    // disable/enable UI parts
    roomInput.disabled = true;
    leaveBtn.disabled = false;
    shareBtn.disabled = false;
  }

  function leaveRoom() {
    // close EventSource
    if (es) { es.close(); es = null; }

    // stop screen share if active
    stopScreenShare();

    // close all peers
    for (const [peerId] of peers) removePeer(peerId);

    // reset UI
    roomInput.disabled = false;
    joinBtn.disabled = false;
    leaveBtn.disabled = true;
    muteBtn.disabled = true;
    shareBtn.disabled = true;
    shareBtn.textContent = '🖥️ Ekran Paylaş';
  }

  // UI bindings
  joinBtn.addEventListener('click', joinRoom);
  leaveBtn.addEventListener('click', leaveRoom);

  shareBtn.addEventListener('click', async () => {
    if (localScreenStream) stopScreenShare();
    else await startScreenShare();
  });

  // Quality controls: when changed during an active share, re-start with new constraints
  if (shareResSel) shareResSel.addEventListener('change', async () => {
    if (!localScreenStream) return;
    stopScreenShare();
    await startScreenShare();
  });
  if (shareFpsSel) shareFpsSel.addEventListener('change', async () => {
    if (!localScreenStream) return;
    stopScreenShare();
    await startScreenShare();
  });
  if (shareAudioChk) shareAudioChk.addEventListener('change', async () => {
    if (!localScreenStream) return;
    stopScreenShare();
    await startScreenShare();
  });

  micSelect.addEventListener('change', async () => {
    currentMicId = micSelect.value || null;
    await startLocal(currentMicId);
  });

  muteBtn.addEventListener('click', () => {
    isMuted = !isMuted;
    const track = localStream?.getAudioTracks?.()[0];
    if (track) track.enabled = !isMuted;
    muteBtn.textContent = isMuted ? '🔈 Aç' : '🔇 Sustur';
  });

  document.querySelectorAll('input[name="br"]').forEach(rb => {
    rb.addEventListener('change', () => {
      currentBitrate = parseInt(rb.value, 10);
      for (const [, p] of peers) {
        if (!p.pc) continue;
        const sender = p.pc.getSenders().find(s => s.track && s.track.kind === 'audio');
        if (sender) { applyBitrate(sender); preferOpus(sender); }
      }
    });
  });

  if (musicModeChk) {
    musicModeChk.addEventListener('change', async () => {
      musicMode = musicModeChk.checked;
      try { await startLocal(currentMicId); } catch (e) { console.warn('Müzik modu mikrofon başlatılamadı', e); }
    });
  }

  // Prepare devices list early (will be empty labels until permission)
  navigator.mediaDevices?.enumerateDevices?.().then(() => populateMics(currentMicId)).catch(() => {});
})();