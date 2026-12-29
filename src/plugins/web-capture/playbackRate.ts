/** Installs a page-local controller; the host retains the target across document loads. */
export function buildPlaybackRateWatcher(
  picker: string,
  target: number | null,
  navigate = false
): string {
  return `(() => {
    ${picker}
    const key = '__studydeskRateController';
    if (window[key]) {
      if (${navigate}) window[key].navigate();
      return true;
    }
    let desired = ${JSON.stringify(target)};
    let current = null;
    let guardUntil = 0;
    let lastInteraction = 0;
    let armedAt = 0;
    let applying = false;
    let frameDocument = null;
    const interacted = () => { lastInteraction = Date.now(); };
    const report = (manual = false) => {
      if (!current) return;
      const rate = Number(current.playbackRate);
      if (Number.isFinite(rate) && rate > 0) console.debug('__STUDYDESK_RATE__' + JSON.stringify({rate, manual}));
    };
    const apply = () => {
      if (!current || desired === null) return;
      applying = true;
      try { current.defaultPlaybackRate = desired; current.playbackRate = desired; } catch (_) {}
      applying = false;
      report();
    };
    const arm = () => {
      // Isolate interactions from the previous lesson (e.g. clicking "next episode"):
      // a pre-arm pointerdown must never make this lesson's async reset to 1x look manual.
      const now = Date.now();
      armedAt = now;
      lastInteraction = 0;
      guardUntil = now + 2000;
      if (desired === null) { desired = Number(current.playbackRate) || 1; report(true); } else apply();
    };
    const hasFreshInteraction = (now) => lastInteraction > 0 && lastInteraction >= armedAt && now - lastInteraction <= 1000;
    const select = () => {
      const next = __sdPickVideo();
      if (next !== current) {
        if (current) for (const type of ['loadstart', 'emptied', 'loadedmetadata', 'canplay', 'playing', 'ratechange']) current.removeEventListener(type, onMedia);
        if (frameDocument) for (const type of ['pointerdown', 'keydown']) frameDocument.removeEventListener(type, interacted, true);
        current = next;
        frameDocument = current && current.ownerDocument !== document ? current.ownerDocument : null;
        if (frameDocument) for (const type of ['pointerdown', 'keydown']) frameDocument.addEventListener(type, interacted, true);
        if (current) { for (const type of ['loadstart', 'emptied', 'loadedmetadata', 'canplay', 'playing', 'ratechange']) current.addEventListener(type, onMedia); arm(); }
      }
    };
    const onMedia = (event) => {
      select();
      if (event.target !== current) return;
      if (event.type === 'loadstart' || event.type === 'emptied') { arm(); return; }
      if (event.type === 'loadedmetadata') { arm(); return; }
      if (event.type === 'canplay' || event.type === 'playing') {
        const now = Date.now();
        if (now < guardUntil && !hasFreshInteraction(now)) apply();
        else report();
        return;
      }
      if (event.type === 'ratechange' && !applying) {
        const rate = Number(current.playbackRate);
        if (!Number.isFinite(rate) || rate <= 0) return;
        if (rate === desired) { report(); return; }
        const now = Date.now();
        if (now < guardUntil && rate === 1 && desired !== 1 && !hasFreshInteraction(now)) {
          report(); apply();
        } else {
          guardUntil = 0;
          desired = rate;
          report(true);
        }
      }
    };
    for (const type of ['pointerdown', 'keydown']) document.addEventListener(type, interacted, true);
    window[key] = {
      set(rate) { desired = rate; guardUntil = 0; select(); apply(); },
      navigate() { if (current) arm(); else select(); },
    };
    select();
    setInterval(select, 300);
    return true;
  })()`;
}
