I’ve been developing a Tampermonkey userscript for streaming video that turns any video into a real-time rhythm game. Unlike pre-rendered "Cock Hero" videos, this generates notes on the fly using the Web Audio API. 

I’ve hit a technical ceiling regarding browser rendering and "ghosting" artifacts, so I’m sharing the code in hopes that someone with better JS/Canvas skills can optimize it and improve on what I have made.

### The Logic: The "Ghost Video" System
Since the script can't predict the future, it uses a **dual-buffered delay system** to sync notes with the video:

* **Real-time Analysis:** The script taps into the video's audio stream and runs it through a frequency analyzer to detect kicks, snares, and high-end transients.
* **The Buffer:** Instead of showing the video and audio instantly, the script stores every video frame in a "pool" and delays the audio output.
* **The Sync:** There is a hard-coded **1.8-second delay**. The notes are spawned the moment a beat is detected; they then travel across the screen for exactly 1.8 seconds. At the exact moment the note reaches the hit-zone, the "Ghost" (delayed) video frame and audio are released from the buffer.
* **The Result:** You see and hear the beat at the same time the note hits the target, even though the "real" video is 1.8 seconds ahead in the background.

### Technical Hurdles
1.  **Note Ghosting:** Despite aggressive canvas clearing (`vCtx.fillRect`) and disabling image smoothing, the notes still leave faint "trails" or look blurry during fast movement.
2.  **Memory Management:** Maintaining a 60FPS frame buffer in browser RAM is heavy. I’ve implemented canvas pooling to reuse objects, but micro-stutters still happen during garbage collection.
3.  **Linear Spacing:** Getting notes to maintain a rigid, constant velocity without "snapping" or "speeding up" near the target was a challenge, now handled by a linear time-projection formula.
4.  **Sense Slider:** Tried to figure out how to find a good floor so too many false notes wont show


The down the line goals were maybe to add consistent sections of note patterns that kinda match the bpm like sets of 3, 2, , etc and a difficulty increase over the video. Other things could be, sugessted by ai, Web Workers and WebGL rendering what ever that means.

Take the code and run with it, open use for all, Public Domain, Do whatever you want with it.


### The Code (v7.0)
The script is designed for streaming video but the logic is portable to almost any HTML5 player.

---------



**Click video or press space bar to start, 2 sec load then plays.**

// ==UserScript==
// @name         PMV Haven Beat Hero
// @namespace    http://tampermonkey.net/
// @version      7.6
// @description  Fixed permanent zoom, black sections, seek desyncs, and optimized memory usage.
// @author       Gemini (Optimized)
// @match        https://pmvhaven.com/*
// @grant        none
// ==/UserScript==

(function() {
    'use strict';

    // --- Configuration & Constants ---
    const DELAY_SEC = 1.8; // Time delay between beat detection and visual hit
    const BUFFER_SIZE = Math.round(DELAY_SEC * 60); // Video frame buffer size based on ~60fps
    const MIN_INTERVAL = 0.25; // Minimum time between beats to prevent double-triggering

    // --- State Management ---
    let frameBuffer = []; // Stores canvas frames for delayed rendering
    let canvasPool = []; // Reuses canvas elements to prevent memory leaks
    let lastRenderedFrame = null;
    let audioBuffer = []; // Stores audio data chunks
    let floatArrayPool = []; // Reuses arrays to reduce Garbage Collection (GC) stutters
    let targetAudioBuffers = 0;
    let beats = []; // Current active "notes" on screen
    let lastBeatTime = 0;
    let lastEnergy = { low: 0, mid: 0 };
    let noiseFloor = 350; // Sensitivity threshold
    let video, vCanvas, vCtx, gCanvas, gCtx, statsBlock;
    let audioContext, analyser, processor, gainNode;
    let isInitialized = false;

    // Initialize the script by finding the video element and setting up canvases
    const init = () => {
        video = document.querySelector('video');
        if (!video) return setTimeout(init, 1000);

        const container = video.parentElement;
        container.style.position = 'relative';

        // Background Video Canvas: renders the delayed video frames
        vCanvas = document.createElement('canvas');
        vCtx = vCanvas.getContext('2d', { alpha: false });
        vCanvas.style.cssText = 'position:absolute; top:0; left:0; width:100%; height:100%; z-index:9998; background:black; pointer-events:none;';

        // Foreground Game Canvas: renders the beat circles and UI
        gCanvas = document.createElement('canvas');
        gCtx = gCanvas.getContext('2d', { alpha: true });
        gCanvas.style.cssText = 'position:absolute; top:0; left:0; width:100%; height:100%; z-index:9999; pointer-events:none;';

        container.appendChild(vCanvas);
        container.appendChild(gCanvas);

        createUI();

        // AudioContext requires user interaction to start
        const triggerStart = () => { if(!isInitialized) startEngine(); };
        window.addEventListener('mousedown', triggerStart, { once: true });
        window.addEventListener('keydown', (e) => {
            if(e.code === "Space") { e.preventDefault(); triggerStart(); }
        });

        // Clear buffers on seek to keep audio/video in sync
        video.addEventListener('seeked', () => {
            while(frameBuffer.length) canvasPool.push(frameBuffer.shift());
            while(audioBuffer.length) {
                let d = audioBuffer.shift();
                floatArrayPool.push(d.l, d.r);
            }
            beats = [];
            lastRenderedFrame = null;
        });

        requestAnimationFrame(render);
    };

    // Create the control panel for Volume and Sensitivity
    function createUI() {
        statsBlock = document.createElement('div');
        statsBlock.style.cssText = 'position:fixed; left:10px; top:50%; transform:translateY(-50%); padding:15px; background:rgba(2,2,5,0.98); color:#f97316; font-family:monospace; z-index:100000; border-radius:8px; border:2px solid #f97316; width:180px; display:flex; flex-direction:column; gap:10px; font-size:11px;';
        statsBlock.innerHTML = `
            <div style="font-weight:bold; text-align:center; color:white; border-bottom:1px solid #333; padding-bottom:5px;">V7.6 OPTIMIZED</div>
            <div>VOL: <input type="range" id="v-sl" min="0" max="2" step="0.1" value="1" style="width:100%;"></div>
            <div>SENSE: <input type="range" id="f-sl" min="100" max="900" step="10" value="350" style="width:100%;"></div>
            <div id="sync-msg" style="color:#ff4444; text-align:center; font-size:10px;">CLICK VIDEO OR<br>PRESS [SPACE] TO START</div>
        `;
        document.body.appendChild(statsBlock);

        statsBlock.querySelector('#v-sl').oninput = (e) => {
            if(gainNode) gainNode.gain.setTargetAtTime(parseFloat(e.target.value), audioContext.currentTime, 0.02);
        };
        statsBlock.querySelector('#f-sl').oninput = (e) => noiseFloor = parseInt(e.target.value);
    }

    // Memory optimization: retrieves an existing array from pool or creates new one
    function getFloatArray(data) {
        let arr = floatArrayPool.pop();
        if (!arr || arr.length !== data.length) arr = new Float32Array(data.length);
        arr.set(data);
        return arr;
    }

    // Set up Web Audio API nodes for beat detection and delayed playback
    async function startEngine() {
        if (isInitialized) return;
        try {
            audioContext = new (window.AudioContext || window.webkitAudioContext)();
            const source = audioContext.createMediaElementSource(video);
            analyser = audioContext.createAnalyser();
            analyser.fftSize = 512;
            gainNode = audioContext.createGain();

            const bufferSize = 4096;
            processor = audioContext.createScriptProcessor(bufferSize, 2, 2);
            targetAudioBuffers = Math.ceil((DELAY_SEC * audioContext.sampleRate) / bufferSize);

            source.connect(analyser);
            analyser.connect(processor);
            processor.connect(gainNode);
            gainNode.connect(audioContext.destination);

            // Manual buffering for audio to match the video delay
            processor.onaudioprocess = (e) => {
                audioBuffer.push({
                    l: getFloatArray(e.inputBuffer.getChannelData(0)),
                    r: getFloatArray(e.inputBuffer.getChannelData(1))
                });

                let oL = e.outputBuffer.getChannelData(0);
                let oR = e.outputBuffer.getChannelData(1);

                if (audioBuffer.length >= targetAudioBuffers) {
                    let d = audioBuffer.shift();
                    oL.set(d.l); oR.set(d.r);
                    floatArrayPool.push(d.l, d.r);
                } else {
                    oL.fill(0); oR.fill(0);
                }
            };

            video.muted = true; // Video element is muted; audio comes from AudioContext
            isInitialized = true;
            const msg = document.getElementById('sync-msg');
            msg.innerText = "LIVE SYNC ACTIVE";
            msg.style.color = "#00ff44";
        } catch(e) { console.error("Audio Context Init Failed:", e); }
    }

    function getCanvasFromPool() {
        let c = canvasPool.pop() || document.createElement('canvas');
        const vw = Math.max(1, video.videoWidth);
        const vh = Math.max(1, video.videoHeight);
        if (c.width !== vw || c.height !== vh) { c.width = vw; c.height = vh; }
        return c;
    }

    // Main animation loop
    function render() {
        requestAnimationFrame(render);
        const rect = video.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return;

        // Handle High DPI displays and responsive resizing
        const dpr = window.devicePixelRatio || 1;
        const targetW = Math.max(1, Math.round(rect.width * dpr));
        const targetH = Math.max(1, Math.round(rect.height * dpr));

        if (vCanvas.width !== targetW || vCanvas.height !== targetH) {
            vCanvas.width = gCanvas.width = targetW;
            vCanvas.height = gCanvas.height = targetH;
        }

        const w = vCanvas.width;
        const h = vCanvas.height;

        // Capture current video frame and store in buffer
        if (!video.paused && !video.ended && video.readyState >= 2) {
            const frame = getCanvasFromPool();
            frame.getContext('2d').drawImage(video, 0, 0, frame.width, frame.height);
            frameBuffer.push(frame);

            if (frameBuffer.length >= BUFFER_SIZE) {
                if (lastRenderedFrame) canvasPool.push(lastRenderedFrame);
                lastRenderedFrame = frameBuffer.shift();
            }

            // Real-time Beat Detection
            if (isInitialized) {
                const data = new Uint8Array(analyser.frequencyBinCount);
                analyser.getByteFrequencyData(data);
                let low = 0, mid = 0;
                for(let i=0; i<6; i++) low += data[i]; // Bass
                for(let i=12; i<35; i++) mid += data[i]; // Mids/Snares

                const currentTime = video.currentTime;
                const check = (val, last, thresh) => (val - last > 180 && val > (noiseFloor * thresh) && (currentTime - lastBeatTime) > MIN_INTERVAL);

                if (check(low, lastEnergy.low, 1.0) || check(mid, lastEnergy.mid, 1.2)) {
                    beats.push({ spawnTime: currentTime, life: 1.0 });
                    lastBeatTime = currentTime;
                }
                lastEnergy = { low, mid };
            }
        }

        // Draw the background (delayed video)
        vCtx.fillStyle = "black";
        vCtx.fillRect(0, 0, w, h);
        if (lastRenderedFrame && lastRenderedFrame.width > 0 && lastRenderedFrame.height > 0) {
            const videoRatio = lastRenderedFrame.width / lastRenderedFrame.height;
            const canvasRatio = w / h;
            let dW, dH, dX, dY;
            if (videoRatio > canvasRatio) {
                dW = w; dH = w / videoRatio; dX = 0; dY = (h - dH) / 2;
            } else {
                dH = h; dW = h * videoRatio; dY = 0; dX = (w - dW) / 2;
            }
            vCtx.drawImage(lastRenderedFrame, dX, dY, dW, dH);
        }

        // Draw the rhythm game overlay
        gCtx.clearRect(0, 0, w, h);
        const y = Math.floor(h * 0.85);
        const hitX = Math.floor(w * 0.15);

        // UI Lane and Hit Target
        gCtx.fillStyle = "rgba(1, 1, 3, 0.85)";
        gCtx.fillRect(0, y - (25 * dpr), w, 50 * dpr);
        gCtx.beginPath();
        gCtx.arc(hitX, y, 25 * dpr, 0, Math.PI*2);
        gCtx.strokeStyle = "white";
        gCtx.lineWidth = 3 * dpr;
        gCtx.stroke();

        // Process and draw each beat circle
        const currentTime = video.currentTime;
        for (let i = beats.length - 1; i >= 0; i--) {
            let b = beats[i];
            let progress = (currentTime - b.spawnTime) / DELAY_SEC;
            let visualX = 1.0 - progress; // Moves right to left
            let cx = Math.floor(hitX + (visualX * (w - hitX)));

            if (visualX <= 0) {
                // Flash effect when hit
                gCtx.beginPath();
                gCtx.arc(hitX, y, (25 + (1-b.life)*30) * dpr, 0, Math.PI*2);
                gCtx.strokeStyle = `rgba(249, 115, 22, ${b.life})`;
                gCtx.stroke();
                b.life -= 0.15;
                if (b.life <= 0) beats.splice(i, 1);
            } else {
                // Moving beat note
                gCtx.fillStyle = "#f97316";
                gCtx.beginPath();
                gCtx.arc(cx, y, 14 * dpr, 0, Math.PI*2);
                gCtx.fill();
            }
        }
    }

    init();
})();
