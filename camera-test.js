// Temporary device trial (documentation/product-studio.md, 7.2). Everything
// stays in memory: no network call, no storage write.
(function () {
  "use strict";

  const MAX_SECONDS = 60;
  const SCAN_BYTES = 4 * 1024 * 1024;
  const WITH_SOUND = [
    "video/mp4;codecs=avc1.42E01F,mp4a.40.2",
    "video/mp4;codecs=avc1,mp4a",
    "video/mp4;codecs=avc1.42E01F,opus",
    "video/mp4",
    "video/webm;codecs=vp9,opus",
    "video/webm;codecs=vp8,opus",
    "video/webm",
  ];
  const SILENT = [
    "video/mp4;codecs=avc1.42E01F",
    "video/mp4;codecs=avc1",
    "video/mp4",
    "video/webm;codecs=vp9",
    "video/webm;codecs=vp8",
    "video/webm",
  ];

  const $ = (id) => document.getElementById(id);
  const live = $("live");
  const playback = $("playback");
  const takes = [];
  let storageLine = "not known";
  let stream = null;
  let recorder = null;
  let file = null;
  let url = null;
  let timer = 0;

  const say = (text) => {
    $("status").textContent = text;
  };
  const yes = (value) => (value ? "yes" : "no");
  const megabytes = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`;
  const errorText = (error) => `${error.name}: ${error.message}`;
  const supported = (type) => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(type);

  function canShare(candidate) {
    try {
      return Boolean(navigator.share && navigator.canShare && navigator.canShare({ files: [candidate] }));
    } catch {
      return false;
    }
  }

  function render() {
    const types = [...new Set([...WITH_SOUND, ...SILENT])];
    const lines = [
      "StudioStrip camera test",
      `Date: ${new Date().toISOString()}`,
      `Browser: ${navigator.userAgent}`,
      `Screen: ${window.screen.width} x ${window.screen.height}, window ${window.innerWidth} x ${window.innerHeight}`,
      `Secure page: ${yes(window.isSecureContext)}`,
      `Camera available to web pages: ${yes(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)}`,
      `Recording available: ${yes(typeof MediaRecorder !== "undefined")}`,
      `Storage available: ${storageLine}`,
      `Private file storage: ${yes(navigator.storage && navigator.storage.getDirectory)}` +
        `, direct writing: ${yes(window.FileSystemFileHandle && "createWritable" in window.FileSystemFileHandle.prototype)}`,
      `Can share an MP4 file: ${yes(canShare(new File(["x"], "a.mp4", { type: "video/mp4" })))}`,
      "",
      "Video types this browser says it can record:",
      ...types.map((type) => `  ${yes(supported(type))}  ${type}`),
    ];
    takes.forEach((take, index) => {
      lines.push("", `Take ${index + 1}`, ...take.lines.map((line) => `  ${line}`));
    });
    if (takes.length === 0) lines.push("", "No video recorded yet.");
    $("report").value = lines.join("\n");
  }

  /** Reads what is really inside the file: codecs and the MP4 rotation mark. */
  async function inspect(blob) {
    const parts =
      blob.size > 2 * SCAN_BYTES ? [blob.slice(0, SCAN_BYTES), blob.slice(blob.size - SCAN_BYTES)] : [blob];
    const bytes = new Uint8Array(await new Blob(parts).arrayBuffer());
    const text = new TextDecoder("latin1").decode(bytes);
    const has = (...marks) => marks.some((mark) => text.includes(mark));
    const container =
      text.slice(4, 8) === "ftyp" ? "MP4" : bytes[0] === 0x1a && bytes[1] === 0x45 ? "WebM" : "unknown";
    const video = has("avc1", "avc3", "V_MPEG4/ISO/AVC")
      ? "H.264"
      : has("hvc1", "hev1")
        ? "HEVC (H.265)"
        : has("vp09", "V_VP9")
          ? "VP9"
          : has("V_VP8")
            ? "VP8"
            : has("av01", "V_AV1")
              ? "AV1"
              : "unknown";
    const sound = has("mp4a", "A_AAC") ? "AAC" : has("Opus", "A_OPUS") ? "Opus" : "none found";

    let rotation = "no mark found";
    const view = new DataView(bytes.buffer);
    for (let at = text.indexOf("tkhd"); at >= 0; at = text.indexOf("tkhd", at + 4)) {
      const matrix = at + 8 + (bytes[at + 4] === 1 ? 32 : 20) + 16;
      if (matrix + 44 > bytes.length || view.getUint32(matrix + 36) === 0) continue; // sound track
      const angle = Math.round((Math.atan2(view.getInt32(matrix + 4), view.getInt32(matrix)) * 180) / Math.PI);
      rotation = `${(angle + 360) % 360} degrees`;
      break;
    }
    return { container, video, sound, rotation };
  }

  /** Waits for the player to read the take; reports what it sees. */
  function playedBack(source) {
    return new Promise((resolve) => {
      let done = false;
      let stored = null;
      const finish = (error) => {
        if (done) return;
        done = true;
        resolve({
          error,
          stored,
          duration: playback.duration,
          width: playback.videoWidth,
          height: playback.videoHeight,
        });
        if (playback.currentTime > 0) playback.currentTime = 0;
      };
      playback.onerror = () => finish("this browser could not play the file");
      playback.onloadedmetadata = () => {
        stored = playback.duration;
        if (Number.isFinite(stored)) return finish(null);
        // No length in the file: jumping far ahead makes the player work it out.
        playback.ondurationchange = () => {
          if (Number.isFinite(playback.duration)) finish(null);
        };
        playback.currentTime = 1e7;
      };
      setTimeout(() => finish(stored === null ? "the player did not answer" : null), 8000);
      playback.src = source;
      playback.load();
    });
  }

  function release() {
    clearInterval(timer);
    if (stream) stream.getTracks().forEach((track) => track.stop());
    stream = null;
    live.srcObject = null;
    live.hidden = true;
  }

  function idle() {
    $("record").disabled = false;
    $("stop").disabled = true;
    $("mic").disabled = false;
  }

  function failed(lines, message) {
    release();
    recorder = null;
    idle();
    say(message);
    takes.push({ lines: [...lines, message] });
    render();
  }

  function startRecorder(candidates, chunks, lines) {
    for (const type of candidates.filter(supported)) {
      try {
        const next = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 4_000_000 });
        next.ondataavailable = (event) => {
          if (event.data.size > 0) chunks.push(event.data);
        };
        next.start(1000);
        lines.push(`Type asked for: ${type}`);
        return next;
      } catch (error) {
        lines.push(`Could not start with ${type} (${errorText(error)})`);
      }
    }
    const next = new MediaRecorder(stream);
    next.ondataavailable = (event) => {
      if (event.data.size > 0) chunks.push(event.data);
    };
    next.start(1000);
    lines.push("Type asked for: none (the browser chose)");
    return next;
  }

  async function record() {
    const mic = $("mic").checked;
    const lines = [`Microphone: ${mic ? "on" : "off"}`];
    $("record").disabled = true;
    $("mic").disabled = true;
    playback.pause();
    say("Starting the camera…");
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === "undefined") {
      return failed(lines, "This browser cannot record here. Open this page in Safari or Chrome.");
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
        audio: mic,
      });
      live.srcObject = stream;
      live.hidden = false;
      await live.play().catch(() => {});

      const camera = stream.getVideoTracks()[0].getSettings();
      lines.push(`Camera said: ${camera.width} x ${camera.height}, ${Math.round(camera.frameRate || 0)} frames a second, facing ${camera.facingMode || "not stated"}`);
      const audio = stream.getAudioTracks()[0];
      if (audio) {
        const set = audio.getSettings();
        lines.push(`Microphone said: echo cancellation ${set.echoCancellation}, noise reduction ${set.noiseSuppression}, automatic level ${set.autoGainControl}, ${set.sampleRate || "?"} Hz`);
      }

      const chunks = [];
      recorder = startRecorder(mic ? WITH_SOUND : SILENT, chunks, lines);
      const current = recorder;
      const started = performance.now();
      current.onerror = (event) => lines.push(`Recording error: ${event.error ? errorText(event.error) : "unknown"}`);
      current.onstop = () => {
        const seconds = (performance.now() - started) / 1000;
        // Also reached without Stop, when a call or lock screen ends the camera.
        lines.push(`Preview shown as: ${live.videoWidth} x ${live.videoHeight}`);
        release();
        recorder = null;
        finishTake(new Blob(chunks, { type: current.mimeType || (chunks[0] && chunks[0].type) || "" }), seconds, lines)
          .catch((error) => say(`Could not read the video. ${errorText(error)}`))
          .finally(idle);
      };
      $("stop").disabled = false;
      say("Recording… 0 seconds");
      timer = setInterval(() => {
        const seconds = Math.floor((performance.now() - started) / 1000);
        say(`Recording… ${seconds} seconds`);
        if (seconds >= MAX_SECONDS) stop();
      }, 500);
    } catch (error) {
      const denied = error.name === "NotAllowedError";
      failed(
        lines,
        denied
          ? "The camera or microphone was not allowed. Allow it in your browser settings, then press Record."
          : `The camera did not start. ${errorText(error)}`,
      );
    }
  }

  function stop() {
    $("stop").disabled = true;
    clearInterval(timer);
    say("Finishing the video…");
    if (recorder && recorder.state !== "inactive") recorder.stop();
  }

  async function finishTake(blob, seconds, lines) {
    if (blob.size === 0) {
      say("The video is empty. Please try again.");
      takes.push({ lines: [...lines, "Result: empty file"] });
      return render();
    }
    const found = await inspect(blob);
    const type = found.container === "MP4" || blob.type.includes("mp4") ? "video/mp4" : "video/webm";
    const extension = type === "video/mp4" ? "mp4" : "webm";
    file = new File([blob], `studiostrip-camera-test-${takes.length + 1}.${extension}`, { type });
    if (url) URL.revokeObjectURL(url);
    url = URL.createObjectURL(file);
    // Share and Save work as soon as they show, before playback is checked.
    const take = { lines };
    file.take = take;
    $("share").hidden = !canShare(file);
    $("take").hidden = false;
    const played = await playedBack(url);
    const stored = Number.isFinite(played.stored);

    lines.push(
      `Type the recorder reported: ${blob.type || "none"}`,
      `Found inside the file: ${found.container}, picture ${found.video}, sound ${found.sound}`,
      `Size: ${megabytes(blob.size)} (${blob.size} bytes)`,
      `Recorded for: ${seconds.toFixed(1)} seconds`,
      `Length stored in the file: ${stored ? `${played.stored.toFixed(1)} seconds` : "none"}`,
      `Length as played back: ${Number.isFinite(played.duration) ? `${played.duration.toFixed(1)} seconds` : "not known"}`,
      played.error
        ? `Playback: ${played.error}`
        : `Picture as played back: ${played.width} x ${played.height} (${played.height > played.width ? "upright" : "wide"})`,
      `Rotation mark in the file: ${found.rotation}`,
      `Can share this video: ${yes(canShare(file))}`,
    );
    takes.push(take);
    say(canShare(file) ? "Done. Play your video below." : "Done. Play your video below. This browser cannot share it; use Save.");
    render();
  }

  async function share() {
    const shared = file;
    let result;
    try {
      // The file alone: extra text can hide apps from the share sheet.
      await navigator.share({ files: [shared] });
      result = "sent to the share sheet";
      say("Sent to the share sheet.");
    } catch (error) {
      result = error.name === "AbortError" ? "closed without sharing" : `failed (${errorText(error)})`;
      say(error.name === "AbortError" ? "Sharing closed." : "Sharing did not work. Use Save.");
    }
    shared.take.lines.push(`Share: ${result}`);
    render();
  }

  function save() {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = file.name;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    file.take.lines.push("Save: pressed");
    say("Look for the file in your downloads.");
    render();
  }

  async function copy() {
    const box = $("report");
    let copied = false;
    try {
      await navigator.clipboard.writeText(box.value);
      copied = true;
    } catch {
      box.select();
      copied = document.execCommand("copy");
    }
    say(copied ? "Report copied. Paste it into your message to us." : "Could not copy. Select the report text and copy it by hand.");
    $("copy").textContent = copied ? "Copied" : "Copy report";
    setTimeout(() => ($("copy").textContent = "Copy report"), 3000);
  }

  function begin() {
    $("gate").hidden = true;
    $("test").hidden = false;
    render();
    if (navigator.storage && navigator.storage.estimate) {
      navigator.storage.estimate().then(
        ({ quota = 0, usage = 0 }) => {
          storageLine = `about ${megabytes(quota - usage)} free of ${megabytes(quota)} (browser's estimate)`;
          render();
        },
        () => {},
      );
    }
  }

  $("record").addEventListener("click", record);
  $("stop").addEventListener("click", stop);
  $("share").addEventListener("click", share);
  $("save").addEventListener("click", save);
  $("copy").addEventListener("click", copy);
  $("adult").addEventListener("click", begin);
  window.addEventListener("pagehide", release);

  // The site's age answer is read, never written.
  let adult = false;
  try {
    adult = window.localStorage.getItem("ss-adult") === "1";
  } catch {
    // Storage blocked: ask.
  }
  if (adult) begin();
  else $("gate").hidden = false;
})();
