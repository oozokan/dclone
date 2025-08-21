(() => {
  const $ = (sel) => document.querySelector(sel);
  const roomInput = $('#roomInput');
  const leaveBtn = $('#leaveBtn');
  const micSelect = $('#micSelect');
  const peersEl = $('#peers'); // no longer used visually
  const screensEl = $('#screens');
  const avatarsEl = $('#avatars');

  const muteBtn = $('#muteBtn');
  const shareBtn = $('#shareBtn');
  const shareAudioChk = $('#shareAudioChk');
  const shareResSel = $('#shareResSel');
  const shareFpsSel = $('#shareFpsSel');
  const musicModeChk = document.getElementById('musicModeChk');
  const memberListEl = document.getElementById('memberList');
  const currentRoomNameEl = document.getElementById('currentRoomName');
  const currentRoomLabelEl = document.getElementById('currentRoomLabel');
  const voiceStatusEl = document.getElementById('voiceStatus');
  const bitrateBadgeEl = document.getElementById('bitrateBadge');
  const roomSettingsBtn = document.getElementById('roomSettingsBtn');

  // Server/channel UI
  const serverButtons = Array.from(document.querySelectorAll('.serverbar .server-btn'));
  const channelListEl = document.getElementById('channelList');
  const serverTitleEl = document.getElementById('serverTitle');

  // Basit sunucu -> oda listesi veri modeli (örnek)
  const serverRooms = {
    server1: ['genel', 'muzik', 'sohbet'],
    server2: ['lobi', 'oyun', 'toplanti'],
    server3: ['radyo', 'afk', 'destek']
  };
  const serverDisplayName = {
    server1: 'Server A',
    server2: 'Server B',
    server3: 'Server C'
  };

  let clientId = Math.random().toString(36).slice(2, 10);
  let serverId = 'server1';
  let roomName = null; // sadece odanın kısa adı (genel)
  let es = null; // EventSource
  let localStream = null;
  let currentMicId = null;
  let currentBitrate = 64000; // bps (room-scoped via localStorage)
  let isMuted = false;
  let musicMode = false;
  let localScreenStream = null;
  const screenSenders = new Map(); // peerId -> RTCRtpSender (video sender)
  const screenAudioSenders = new Map(); // peerId -> RTCRtpSender (screen audio sender)
  const makingOffer = new Map(); // peerId -> boolean
  const isOfferer = (peerId) => clientId > peerId; // deterministik: büyük ID teklif başlatır
  const isPolite = (peerId) => clientId < peerId; // küçük ID daha "polite"

  // peerId -> { pc, audioEl, card, playStream, name }
  const peers = new Map();

  function fullRoomKey(srv, room){ return `${srv}/${room}`; }
  function getRoomBitrateKey(srv, room){ return `room:${srv}:${room}:bitrate`; }
  function loadRoomBitrate(srv, room){ const v = parseInt(localStorage.getItem(getRoomBitrateKey(srv, room) )||'0',10); return Number.isFinite(v) && v>0 ? v : 128000; }
  function saveRoomBitrate(srv, room, bps){ localStorage.setItem(getRoomBitrateKey(srv, room), String(bps)); updateBitrateUI(bps); applyBitrateAll(bps); }
  function updateBitrateUI(bps){ bitrateBadgeEl.textContent = `${Math.round(bps/1000)} kbps`; }

  function setVoiceStatus(ok){
    if (!voiceStatusEl) return;
    voiceStatusEl.classList.toggle('ok', !!ok);
    voiceStatusEl.classList.toggle('err', !ok);
    voiceStatusEl.textContent = ok ? 'Ses bağlantısı kuruldu' : 'Ses bağlantısı bekleniyor';
  }

  function renderAvatarsIfNoShares(){
    const anyShare = !!screensEl.querySelector('.screen');
    avatarsEl.innerHTML = '';
    avatarsEl.classList.toggle('hidden', anyShare);
    if (anyShare) return;
    // show avatars for peers including self placeholder
    const makeCard = (id, me=false)=>{
      const card = document.createElement('div'); card.className='avatar-card';
      const av = document.createElement('div'); av.className='avatar'; av.textContent=(id||'?').slice(0,2).toUpperCase();
      const name = document.createElement('div'); name.className='name'; name.textContent = me? 'Ben' : id;
      card.appendChild(av); card.appendChild(name);
      return card;
    };
    avatarsEl.appendChild(makeCard(clientId,true));
    for (const [id] of peers) avatarsEl.appendChild(makeCard(id));
  }

  function refreshMemberList(){
    if (!memberListEl) return;
    memberListEl.innerHTML = '';
    const selfItem = document.createElement('div'); selfItem.className='member';
    selfItem.innerHTML = `<div class="avatar">ME</div><div class="name">${clientId}</div>`;
    memberListEl.appendChild(selfItem);
    for (const [id] of peers){
      const el = document.createElement('div'); el.className='member';
      el.innerHTML = `<div class="avatar">${id.slice(0,2).toUpperCase()}</div><div class="name">${id}</div>`;
      memberListEl.appendChild(el);
    }
  }

  function updateRoomLabels(){
    const label = roomName ? `${serverDisplayName[serverId] || serverId} / ${roomName}` : '-';
    if (currentRoomNameEl) currentRoomNameEl.textContent = label;
    if (currentRoomLabelEl) currentRoomLabelEl.textContent = label;
  }

  function getPeer(peerId) {
    let p = peers.get(peerId);
    if (!p) {
      ensurePeerAudio(peerId);
      p = peers.get(peerId);
    }
    return p;
  }

  // Helper: create audio card (hidden, audio sink only)
  function ensurePeerAudio(peerId) {
    if (peers.has(peerId)) return peers.get(peerId).audioEl;
    const audio = document.createElement('audio');
    audio.autoplay = true; audio.controls = false; audio.style.display='none';
    document.body.appendChild(audio);
    const playStream = new MediaStream();
    peers.set(peerId, { pc: null, audioEl: audio, playStream });
    refreshMemberList();
    renderAvatarsIfNoShares();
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
      p.audioEl?.remove();
      peers.delete(peerId);
    }
    refreshMemberList();
    renderAvatarsIfNoShares();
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

    const toolbar = document.createElement('div');
    toolbar.className = 'toolbar';
    const fsBtn = document.createElement('button');
    fsBtn.className = 'icon-btn'; fsBtn.title = 'Tam ekran'; fsBtn.textContent = '⛶';
    fsBtn.addEventListener('click', () => {
      const target = card;
      if (document.fullscreenElement) document.exitFullscreen().catch(()=>{});
      else target.requestFullscreen?.().catch(()=>{});
    });
    toolbar.appendChild(fsBtn);

    video.addEventListener('dblclick', () => {
      if (document.fullscreenElement) document.exitFullscreen().catch(()=>{});
      else video.requestFullscreen?.().catch(()=>{});
    });

    card.appendChild(title);
    card.appendChild(toolbar);
    card.appendChild(video);
    screensEl.appendChild(card);
    avatarsEl.classList.add('hidden');
    return video;
  }

  function removeScreen(peerId) {
    const card = document.getElementById(`screen-${peerId}`);
    if (card) card.remove();
    renderAvatarsIfNoShares();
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
        await sendSignal({ room: fullRoomKey(serverId, roomName), from: clientId, to: targetId, dataType: 'offer', data: pc.localDescription });
      } catch (e) { console.warn('negotiationneeded failed', e); }
      finally { makingOffer.set(targetId, false); }
    };

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        sendSignal({ room: fullRoomKey(serverId, roomName), from: clientId, to: targetId, dataType: 'ice', data: e.candidate });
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
        e.track.onended = () => { try { p.playStream.removeTrack(e.track); } catch {} };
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
      await sendSignal({ room: fullRoomKey(serverId, roomName), from: clientId, to: targetId, dataType: 'offer', data: pc.localDescription });
    } catch (e) { console.warn('makeOffer failed', e); }
    finally { makingOffer.set(targetId, false); }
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
    await sendSignal({ room: fullRoomKey(serverId, roomName), from: clientId, to: fromId, dataType: 'answer', data: pc.localDescription });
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
    await fetch('/signal', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  }

  async function startLocal(deviceId) {
    const baseAudio = musicMode ? { channelCount:2, sampleRate:48000, echoCancellation:false, noiseSuppression:false, autoGainControl:false } : true;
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
        try { await track.applyConstraints({ channelCount:2, sampleRate:48000, echoCancellation:false, noiseSuppression:false, autoGainControl:false }); } catch {}
      }
    }

    for (const [, p] of peers) {
      if (!p.pc) continue;
      const sender = p.pc.getSenders().find(s => s.track && s.track.kind === 'audio');
      if (sender) { await sender.replaceTrack(track); applyBitrate(sender); preferOpus(sender); }
      else if (track) { const s = p.pc.addTrack(track, localStream); applyBitrate(s); preferOpus(s); }
    }
    setVoiceStatus(true);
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
      params.encodings[0].maxBitrate = currentBitrate;
      sender.setParameters(params).catch(() => {});
    } catch {}
  }

  function applyBitrateAll(bps){
    currentBitrate = bps;
    updateBitrateUI(bps);
    for (const [, p] of peers){
      if (!p.pc) continue;
      const sender = p.pc.getSenders().find(s => s.track && s.track.kind === 'audio');
      if (sender) { try { const prm = sender.getParameters(); if(!prm.encodings||!prm.encodings.length) prm.encodings=[{}]; prm.encodings[0].maxBitrate=bps; sender.setParameters(prm); } catch {} }
    }
  }

  // Screen share controls (1080/60 default via selects)
  async function startScreenShare() {
    if (localScreenStream) return;
    try {
      const wantAudio = !!(shareAudioChk && shareAudioChk.checked);
      const height = parseInt(shareResSel?.value || '1080', 10);
      const fps = parseInt(shareFpsSel?.value || '60', 10);
      const ua = (navigator.userAgent || '').toLowerCase();
      const isFirefoxLike = ua.includes('firefox') || ua.includes('zen');
      const constraints = {
        video: { frameRate:{ideal:fps}, height:{ideal:height}, width: height===1080?{ideal:1920}:{ideal:1280} },
        audio: wantAudio ? { channelCount:2, sampleRate:48000, echoCancellation:false, noiseSuppression:false, autoGainControl:false } : false
      };
      const stream = await navigator.mediaDevices.getDisplayMedia(constraints);
      localScreenStream = stream;

      const vtrack = stream.getVideoTracks()[0];
      if (vtrack) { try { vtrack.contentHint = 'motion'; } catch {} vtrack.onended = () => stopScreenShare();
        for (const [peerId, p] of peers) { if (!p.pc) continue; const existing = screenSenders.get(peerId); if (existing) { try { await existing.replaceTrack(vtrack); } catch {} } else { const s = p.pc.addTrack(vtrack, localScreenStream); screenSenders.set(peerId, s); } }
      }
      const atrack = stream.getAudioTracks()[0];
      if (!atrack && (shareAudioChk?.checked)) {
        const msg = isFirefoxLike ? 'Zen/Firefox’ta ekran sesini yalnızca "Tarayıcı Sekmesi" seçip "Sekme sesini paylaş" işaretleyerek paylaşabilirsiniz.' : 'Ekran sesini göndermek için paylaşım penceresinde ses paylaşımını işaretleyin.';
        setTimeout(() => alert(msg), 0);
      }
      if (atrack) { try { atrack.contentHint = 'music'; } catch {} for (const [peerId, p] of peers) { if (!p.pc) continue; const sA = p.pc.addTrack(atrack, localScreenStream); screenAudioSenders.set(peerId, sA); } }
      shareBtn.textContent = '🛑 Paylaşımı Durdur';
      avatarsEl.classList.add('hidden');
    } catch (e) { console.warn('Ekran paylaşılamadı', e); }
  }

  function stopScreenShare() {
    if (!localScreenStream) return;
    try { for (const track of localScreenStream.getTracks()) track.stop(); } catch {}
    for (const [peerId, sender] of screenSenders) { try { const p = peers.get(peerId); if (p?.pc && sender) p.pc.removeTrack(sender); } catch {} }
    for (const [peerId, sender] of screenAudioSenders) { try { const p = peers.get(peerId); if (p?.pc && sender) p.pc.removeTrack(sender); } catch {} }
    screenSenders.clear(); screenAudioSenders.clear(); localScreenStream = null; shareBtn.textContent = '🖥️ Ekran Paylaş';
    renderAvatarsIfNoShares();
  }

  async function populateMics(selectedId) {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const mics = devices.filter(d => d.kind === 'audioinput');
    micSelect.innerHTML = '';
    for (const d of mics) {
      const opt = document.createElement('option');
      opt.value = d.deviceId; opt.textContent = d.label || `Mikrofon (${d.deviceId.slice(0,6)}...)`;
      if (selectedId && selectedId === d.deviceId) opt.selected = true;
      micSelect.appendChild(opt);
    }
    if (!mics.length) { const opt = document.createElement('option'); opt.textContent = 'Mikrofon bulunamadı'; micSelect.appendChild(opt); }
  }

  function setupSSE(){
    if (!roomName) return;
    const key = fullRoomKey(serverId, roomName);
    if (es) { es.close(); es = null; }
    es = new EventSource(`/sse?room=${encodeURIComponent(key)}&id=${encodeURIComponent(clientId)}`);
    es.addEventListener('welcome', (ev) => {
      const payload = JSON.parse(ev.data);
      (payload.peers || []).forEach(pid => { if (isOfferer(pid)) makeOffer(pid); else getPeer(pid); });
      setVoiceStatus(true);
      refreshMemberList();
      renderAvatarsIfNoShares();
    });
    es.addEventListener('peer-joined', (ev) => { const { id } = JSON.parse(ev.data); if (id && id !== clientId) { if (isOfferer(id)) makeOffer(id); else getPeer(id); refreshMemberList(); renderAvatarsIfNoShares(); } });
    es.addEventListener('peer-left', (ev) => { const { id } = JSON.parse(ev.data); removePeer(id); removeScreen(id); });
    es.addEventListener('signal', async (ev) => { const { from, dataType, data } = JSON.parse(ev.data); if (from === clientId) return; if (dataType === 'offer') await handleOffer(from, data); else if (dataType === 'answer') await handleAnswer(from, data); else if (dataType === 'ice') await handleIce(from, data); });

    // Otomatik yeniden bağlanma / görünür durum
    es.onerror = () => { setVoiceStatus(false); };
  }

  async function joinRoom() {
    const targetRoom = roomInput.value.trim() || serverRooms[serverId]?.[0] || 'genel';
    roomName = targetRoom;
    currentBitrate = loadRoomBitrate(serverId, roomName);
    updateBitrateUI(currentBitrate);
    updateRoomLabels();

    try { await startLocal(currentMicId); } catch (e) { alert('Mikrofona erişilemedi: ' + e.message); return; }

    await populateMics(currentMicId);
    muteBtn.disabled = false; shareBtn.disabled = false; leaveBtn.disabled = false;

    setupSSE();
  }

  function leaveRoom() {
    if (es) { es.close(); es = null; }
    stopScreenShare();
    for (const [peerId] of peers) removePeer(peerId);
    muteBtn.disabled = true; shareBtn.disabled = true; leaveBtn.disabled = true; setVoiceStatus(false);
    renderAvatarsIfNoShares();
  }

  // Kanal listesi sunucuya göre kurulsun
  function renderChannels(){
    const rooms = serverRooms[serverId] || [];
    serverTitleEl.textContent = `${serverDisplayName[serverId] || serverId} Kanalları`;
    channelListEl.innerHTML = '';
    rooms.forEach((r, idx) => {
      const b = document.createElement('button');
      b.className = 'chan';
      b.dataset.server = serverId;
      b.dataset.room = r;
      b.textContent = `# ${r}`;
      b.addEventListener('click', async () => {
        if (roomName === r) return;
        if (roomName) { leaveRoom(); }
        roomInput.value = r;
        document.querySelectorAll('.chan').forEach(el=>el.classList.remove('active'));
        b.classList.add('active');
        await joinRoom();
      });
      channelListEl.appendChild(b);
      if (idx === 0) b.classList.add('active');
    });
  }

  // Server seçimi
  serverButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      const sid = btn.dataset.server;
      if (!sid || sid === serverId) return;
      serverButtons.forEach(b=>b.classList.remove('active'));
      btn.classList.add('active');
      // mevcut odadan çık ve yeni sunucunun ilk odasına geç
      if (roomName) leaveRoom();
      serverId = sid;
      renderChannels();
      const first = serverRooms[serverId]?.[0];
      if (first){ roomInput.value = first; joinRoom(); }
    });
  });

  // Room settings: set bitrate for this room (applies locally to senders)
  if (roomSettingsBtn){
    roomSettingsBtn.addEventListener('click', () => {
      const kbpsStr = prompt('Oda için ses bit hızı (kbps):', String(Math.round(currentBitrate/1000)));
      const kbps = parseInt(kbpsStr || '0', 10);
      if (!kbps || kbps < 16) return;
      saveRoomBitrate(serverId, roomName || (serverRooms[serverId]?.[0]||'genel'), kbps*1000);
    });
  }

  shareBtn.addEventListener('click', async () => {
    if (localScreenStream) stopScreenShare(); else await startScreenShare();
  });

  shareResSel?.addEventListener('change', async ()=>{ if (!localScreenStream) return; stopScreenShare(); await startScreenShare(); });
  shareFpsSel?.addEventListener('change', async ()=>{ if (!localScreenStream) return; stopScreenShare(); await startScreenShare(); });
  shareAudioChk?.addEventListener('change', async ()=>{ if (!localScreenStream) return; stopScreenShare(); await startScreenShare(); });

  micSelect.addEventListener('change', async () => { currentMicId = micSelect.value || null; await startLocal(currentMicId); });

  muteBtn.addEventListener('click', () => {
    isMuted = !isMuted; const track = localStream?.getAudioTracks?.()[0]; if (track) track.enabled = !isMuted; muteBtn.textContent = isMuted ? '🔈 Aç' : '🎤';
  });

  if (musicModeChk) {
    musicModeChk.addEventListener('change', async () => { musicMode = musicModeChk.checked; try { await startLocal(currentMicId); } catch (e) { console.warn('Müzik modu mikrofon başlatılamadı', e); } });
  }

  // İlk yükleme: 1080p/60 varsayılan seçilmiş halde
  shareResSel && (shareResSel.value = '1080');
  shareFpsSel && (shareFpsSel.value = '60');

  // Başlangıçta kanal listesini kur ve ilk odaya bağlan
  renderChannels();
  const initial = serverRooms[serverId]?.[0];
  if (initial){ roomInput.value = initial; joinRoom(); }

  // Başlangıçta avatarları göster
  renderAvatarsIfNoShares();
})();