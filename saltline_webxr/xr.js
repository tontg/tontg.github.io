/* Saltline WebXR adapter. No runtime downloads, build step, or server API. */
(function () {
  'use strict';
  const DEFAULT_PROFILE = 'ultra';
  const RESUPPLY_ROUNDS = 150;
  const RESUPPLY_RADIUS = 2;
  const PROFILES = {
    ultra: { scale: 1.15, foveation: 0.35, hz: 72, rain: 0.45 },
    sharp: { scale: 1, foveation: 0.5, hz: 72, rain: 0.35 },
    balanced: { scale: 0.85, foveation: 0.7, hz: 72, rain: 0.25 },
    performance: { scale: 0.7, foveation: 1, hz: 72, rain: 0.12 }
  };

  function attach(g) {
    if (g.showcase || !g.player || !g.weapon.root) return;
    const T = g.THREE, renderer = g.renderer, input = g.input;
    const spawn = g.level.playerStart?.pos;
    const controls = new SaltlineXRInput.TouchInput();
    const rig = new T.Group();
    rig.name = 'XR locomotion rig';
    const trackedCamera = new T.PerspectiveCamera(74, 1, 0.06, 180);
    // Keep the original camera as a world-space proxy for audio, AI, rain and FX.
    // Only this camera receives WebXR poses; desktop systems never own its transform.
    rig.add(trackedCamera);
    rig.visible = false;
    g.scene.add(rig);
    const head = new T.Vector3(0, 1.65, 0), lastHead = new T.Vector3();
    const headRotation = new T.Quaternion(), worldRotation = new T.Quaternion();
    const physicalDelta = new T.Vector3(), offset = new T.Vector3();
    const direction = new T.Vector3(), muzzle = new T.Vector3(), toMuzzle = new T.Vector3();
    const up = new T.Vector3(0, 1, 0), weapon = g.weapon.root;
    // PAC-9 grip anchors in model space. The rear grip stays fixed as the
    // forward hand turns the weapon around it.
    const weaponRest = new T.Vector3(0, 0.015, -0.03);
    const rearGrip = new T.Vector3(0, -0.1, 0.073);
    const foregrip = new T.Vector3(0, -0.04, -0.255);
    const rearGripAtRest = rearGrip.clone().add(weaponRest);
    const foregripAtRest = foregrip.clone().add(weaponRest);
    const gripAxis = foregrip.clone().sub(rearGrip).normalize();
    const supportPoint = new T.Vector3(), supportAxis = new T.Vector3();
    const supportRotation = new T.Quaternion();
    const hands = [], labels = [];
    const xr = g.xr = {
      active: false, focused: false, poseValid: false, session: null,
      rig, camera: trackedCamera, controls, dominantHand: 'right',
      beforeFrame, afterFrame, updatePlayerCamera, render, aim,
      stats: () => ({ active: xr.active, profile: profileName, targetHz: profile.hz,
        frameRate: xr.session?.frameRate || null, foveation, framebufferScale: profile.scale,
        calls: renderer.info.render.calls, triangles: renderer.info.render.triangles,
        frameMs: +(frameMs || 0).toFixed(2), tracking: xr.poseValid }),
      end: () => xr.session?.end()
    };
    let yaw = 0, trackingBaseline = false, headingBaseline = false, seatedLift = 0, crouchDrop = 0;
    let referenceHeight = null, physicalCrouch = false;
    let gameplayEnabled = false, pending = false, snapshot = null;
    let twoHanded = false, supportClaimed = false;
    let profileName = DEFAULT_PROFILE, profile = PROFILES[profileName], foveation = profile.foveation;
    let frameMs = 0, qualityTime = 0, slowFrames = 0, hudTime = 0, aimTime = 0;
    let startedAt = 0, flashUntil = 0, status = '', message = '', messageUntil = 0;
    let prompt = '', promptProgress = 0;
    let previousState = '', previousPlayerPos = new T.Vector3();
    const panel = createLauncher();
    const canvas = document.createElement('canvas');
    canvas.width = 1024; canvas.height = 384;
    const ctx = canvas.getContext('2d');
    const texture = new T.CanvasTexture(canvas);
    texture.colorSpace = T.SRGBColorSpace;
    texture.minFilter = T.LinearFilter;
    texture.generateMipmaps = false;
    const hud = new T.Mesh(new T.PlaneGeometry(1.05, 0.394),
      new T.MeshBasicMaterial({ map: texture, transparent: true, depthTest: false, depthWrite: false, toneMapped: false }));
    hud.name = 'XR status and radio'; hud.renderOrder = 1000; hud.frustumCulled = false;
    hud.visible = false;
    g.scene.add(hud);
    const reticle = new T.Mesh(new T.SphereGeometry(1, 8, 6),
      new T.MeshBasicMaterial({ color: 0xffc977, toneMapped: false }));
    reticle.name = 'XR weapon aim'; reticle.visible = false;
    g.scene.add(reticle);

    renderer.xr.enabled = true;
    renderer.xr.setReferenceSpaceType('local-floor');
    renderer.xr.addEventListener('sessionend', () => { if (!xr.active) g.render.resize(); });
    for (let index = 0; index < 2; index++) {
      const ray = renderer.xr.getController(index), grip = renderer.xr.getControllerGrip(index);
      rig.add(ray, grip);
      const body = new T.Mesh(new T.CylinderGeometry(0.022, 0.027, 0.11, 8),
        new T.MeshStandardMaterial({ color: 0x7a858b, roughness: 0.9 }));
      body.rotation.x = -0.3; body.position.y = -0.035;
      grip.add(body);
      const hand = { ray, grip, body, source: null };
      hands.push(hand);
      ray.addEventListener('connected', event => { hand.source = event.data; controls.reset(); resetSupport(); mountWeapon(); });
      ray.addEventListener('disconnected', () => {
        hand.source = null; controls.reset(); reticle.visible = false;
        resetSupport();
        if (weapon.parent === ray) rig.attach(weapon);
      });
    }

    const base = {};
    for (const key of ['update', 'endFrame', 'down', 'pressed', 'requestLock', 'describeMode', 'setGameplay']) base[key] = input[key]?.bind(input);
    input.update = dt => {
      if (!xr.active) return base.update(dt);
      input.look.dx = input.look.dy = 0;
      input.mode = 'xr'; input.locked = false;
      controls.update(xr.focused && xr.poseValid ? xr.session.inputSources : [], xr.dominantHand, gameplayEnabled && xr.focused && xr.poseValid);
      if (controls.turn) { yaw += controls.turn; updatePlayerCamera(); }
      input.crouch = controls.crouch || (gameplayEnabled && physicalCrouch);
      const gun = gunHand();
      const tracked = !!gun?.ray.visible && xr.focused && xr.poseValid;
      updateWeaponPose(dt, gun, tracked && gameplayEnabled);
      let weaponLowered = false;
      if (tracked && weapon.parent === gun.ray) {
        // Use this frame's actual barrel direction, including two-hand aiming.
        weapon.getWorldQuaternion(worldRotation);
        // Leave a small margin for pose noise around horizontal.
        weaponLowered = direction.set(0, 0, -1).applyQuaternion(worldRotation).y < -0.001;
      }
      input.sprint = controls.sprint && !input.crouch && weaponLowered;
      // The click selects running speed. Stick pressure only picks the
      // direction so pressing in while partly tilted cannot slow the run.
      const magnitude = input.sprint ? Math.hypot(controls.move.x, controls.move.y) : 1;
      input.move.x = controls.move.x / magnitude;
      input.move.y = controls.move.y / magnitude;
      input.fire = controls.fire && tracked && !input.sprint;
      input.ads = tracked && !input.sprint && (controls.ads || twoHanded);
      if (g.game.state === 'paused' && controls.pressed('reload')) { void xr.end(); return; }
      if (controls.pressed('fire') && xr.focused && xr.poseValid && ['paused', 'dead', 'complete'].includes(g.game.state)) {
        if (g.game.state === 'paused') g.game.resume();
        else { g.game.start({ skipIntro: true }); resetTracking(); }
        controls.reset(); input.fire = false;
      }
    };
    input.endFrame = () => xr.active ? controls.endFrame() : base.endFrame();
    input.down = action => {
      if (!xr.active) return base.down(action);
      if (!xr.focused || !xr.poseValid || (!gameplayEnabled && action !== 'pause')) return false;
      return controls.down(action) || (action === 'interact' && !supportClaimed && controls.down('support'));
    };
    input.pressed = action => xr.active ? (xr.focused && (gameplayEnabled || action === 'pause') && controls.pressed(action)) : base.pressed(action);
    input.requestLock = () => { if (!xr.active) return base.requestLock(); };
    input.describeMode = () => xr.active ? 'Touch controllers active' : base.describeMode();
    input.setGameplay = enabled => {
      gameplayEnabled = !!enabled;
      base.setGameplay(enabled);
      if (xr.active) { controls.reset(); resetSupport(); }
    };

    // The visible feedback is shared with the game; no HTML overlay is required in VR.
    for (const [key, capture] of [
      ['setObjective', text => { status = text || ''; }],
      ['setPrompt', (text, progress = 0) => { prompt = text || ''; promptProgress = progress; }],
      ['message', (text, duration = 3) => { message = text || ''; messageUntil = performance.now() + duration * 1000; }],
      ['radio', (text, duration = 5) => { message = typeof text === 'string' ? text : text?.text || ''; messageUntil = performance.now() + duration * 1000; }]
    ]) {
      const original = g.hud[key]?.bind(g.hud);
      if (original) g.hud[key] = (...args) => { capture(...args); return original(...args); };
    }
    g.events.on('weapon:fire', () => pulse(xr.dominantHand, 0.28, 28));
    g.events.on('player:hitEnemy', event => { flashUntil = performance.now() + 130; pulse(xr.dominantHand, event.killed ? 0.65 : 0.4, 45); });
    g.events.on('player:hit', () => { pulse('left', 0.6, 100); pulse('right', 0.6, 100); });
    g.events.on('weapon:reload', event => { if (event.phase === 'done') pulse(xr.dominantHand, 0.4, 65); });
    g.events.on('objective:done', () => { pulse('left', 0.6, 140); pulse('right', 0.6, 140); });
    g.events.on('game:state', () => {
      if (!xr.active) return;
      controls.reset(); input.fire = input.ads = false;
      if (g.game.state === 'playing') resetTracking();
    });
    document.addEventListener('visibilitychange', () => {
      if (xr.active && document.hidden) loseFocus();
    });
    navigator.xr?.addEventListener('devicechange', detect);
    void detect();

    function createLauncher() {
      const box = document.createElement('section');
      box.id = 'xr-launcher'; box.setAttribute('aria-label', 'Virtual reality');
      box.innerHTML = '<button id="xr-enter" type="button" disabled>Checking VR support…</button>' +
        '<p id="xr-status" role="status">WebXR · Meta Quest 3 / Touch Plus</p>' +
        '<details><summary>VR controls & comfort</summary>' +
        '<label>Rendering <select id="xr-profile"><option value="ultra">Ultra</option><option value="sharp">Sharp</option><option value="balanced">Balanced</option><option value="performance">Performance</option></select></label>' +
        '<label><input id="xr-left" type="checkbox"> Left-handed weapon (swaps sticks and actions)</label>' +
        '<label><input id="xr-seated" type="checkbox"> Seated height assist</label>' +
        '<small>Off hand: tilt forward, hold down the thumbstick, and point the weapon below horizontal to sprint. Release the click to walk. Hold grip near the foregrip to aim with both hands. Hold trigger or the primary face button to use a relay. The secondary face button pauses.</small>' +
        '<small>Weapon hand: trigger fires, grip steadies aim, stick turns 30° (release to turn again), stick down crouches, primary face button jumps, secondary reloads.</small>' +
        '<small>Right-handed: A jump · B reload · X use · Y pause. While paused: trigger resumes, B exits VR. Trigger retries after death or extraction.</small>' +
        '<small>Movement follows your head. You can also walk and crouch physically within your boundary. Seated assist raises your view to standing height.</small></details>';
      document.getElementById('app').appendChild(box);
      box.querySelector('#xr-profile').value = DEFAULT_PROFILE;
      box.querySelector('button').addEventListener('click', enter);
      return box;
    }

    async function detect() {
      const button = panel.querySelector('button');
      if (!window.isSecureContext) {
        button.textContent = 'VR requires HTTPS';
        panel.querySelector('#xr-status').textContent = 'Use HTTPS (GitHub Pages works), or localhost for development.';
        return;
      }
      if (!navigator.xr) {
        button.textContent = 'VR unavailable in this browser';
        panel.querySelector('#xr-status').textContent = 'Open this page in Meta Quest Browser to enter VR. Desktop play is available.';
        return;
      }
      try {
        const supported = await navigator.xr.isSessionSupported('immersive-vr');
        button.disabled = !supported;
        button.textContent = supported ? 'ENTER VR' : 'No VR headset detected';
      } catch {
        button.textContent = 'VR access unavailable';
        panel.querySelector('#xr-status').textContent = 'Open the page directly and allow immersive VR access in your browser.';
      }
    }

    async function enter() {
      if (pending || xr.active) return;
      pending = true;
      const button = panel.querySelector('button');
      button.disabled = true;
      profileName = panel.querySelector('#xr-profile').value;
      profile = PROFILES[profileName]; foveation = profile.foveation;
      xr.dominantHand = panel.querySelector('#xr-left').checked ? 'left' : 'right';
      renderer.xr.setFramebufferScaleFactor(profile.scale);
      renderer.xr.setFoveation(foveation);
      // requestSession is invoked directly inside the user gesture.
      try {
        const session = await navigator.xr.requestSession('immersive-vr', {
          requiredFeatures: ['local-floor'], optionalFeatures: ['bounded-floor', 'layers']
        });
        xr.session = session;
        session.addEventListener('end', cleanup, { once: true });
        session.addEventListener('visibilitychange', () => {
          xr.focused = session.visibilityState === 'visible';
          if (!xr.focused) loseFocus(); else resetTracking();
        });
        saveAndOptimize();
        xr.active = true; xr.focused = session.visibilityState === 'visible';
        document.documentElement.classList.add('in-xr');
        input.exitLock();
        input.mode = 'xr';
        if (g.game.state === 'playing') gameplayEnabled = true;
        else if (g.game.state === 'paused') g.game.resume();
        else g.game.start({ skipIntro: true });
        yaw = g.player.yaw;
        rig.visible = hud.visible = true;
        startedAt = performance.now();
        frameMs = qualityTime = slowFrames = hudTime = 0;
        crouchDrop = 0;
        resetReferenceSpace(); mountWeapon();
        await renderer.xr.setSession(session);
        renderer.xr.getReferenceSpace()?.addEventListener('reset', resetReferenceSpace);
        if (session.supportedFrameRates && session.updateTargetFrameRate) {
          const rates = Array.from(session.supportedFrameRates);
          if (rates.includes(profile.hz)) await session.updateTargetFrameRate(profile.hz).catch(() => {});
        }
        g.audio.resume?.();
      } catch (error) {
        if (xr.session) { try { await xr.session.end(); } catch {} }
        cleanup();
        panel.querySelector('#xr-status').textContent = 'Could not enter VR: ' + error.message + '. Try again or continue on desktop.';
      } finally { pending = false; button.disabled = false; }
    }

    function saveAndOptimize() {
      snapshot = {
        shadows: renderer.shadowMap.enabled, toneMapping: renderer.toneMapping, exposure: renderer.toneMappingExposure,
        parent: weapon.parent, position: weapon.position.clone(), quaternion: weapon.quaternion.clone(), visible: weapon.visible,
        mode: input.mode, rain: g.ground.rainLevel, reflections: g.ground.planar?.enabled,
        layers: [], lights: [], textures: [], hands: [], quality: { ...g.quality }
      };
      for (const hand of g.weapon.desktopHands || []) { snapshot.hands.push([hand, hand.visible]); hand.visible = false; }
      weapon.traverse(object => { snapshot.layers.push([object, object.layers.mask]); object.layers.set(0); });
      renderer.shadowMap.enabled = false;
      renderer.toneMapping = T.ACESFilmicToneMapping;
      // Fixed material light counts, but no per-fragment work from temporary lights.
      g.scene.traverse(object => {
        if (object.isPointLight || object.isSpotLight) { snapshot.lights.push([object, object.visible]); object.visible = false; }
        const materials = object.material ? (Array.isArray(object.material) ? object.material : [object.material]) : [];
        for (const material of materials) for (const value of Object.values(material)) {
          if (value?.isTexture && value.anisotropy > 2 && !snapshot.textures.some(item => item[0] === value)) {
            snapshot.textures.push([value, value.anisotropy]); value.anisotropy = 2; value.needsUpdate = true;
          }
        }
      });
      g.ground.setReflections?.(false);
      if (g.ground.uniforms?.uReflOn) g.ground.uniforms.uReflOn.value = 0;
      g.ground.setRain?.(profile.rain);
      g.quality.planar = 0;
      g.quality.motionBlur = false;
      const originalStats = g.render.stats.bind(g.render);
      snapshot.stats = originalStats;
      g.render.stats = () => xr.active ? { ...originalStats(), calls: renderer.info.render.calls, tris: renderer.info.render.triangles, advanced: false, xr: xr.stats() } : originalStats();
    }

    function cleanup() {
      if (!snapshot && !xr.active) { xr.session = null; return; }
      const wasActive = xr.active;
      if (wasActive) g.game.pause();
      xr.active = xr.focused = xr.poseValid = false;
      controls.reset();
      input.fire = input.ads = input.sprint = input.crouch = false;
      input.move.x = input.move.y = input.look.dx = input.look.dy = 0;
      rig.visible = hud.visible = reticle.visible = false;
      for (const label of labels) label.mesh.visible = false;
      document.documentElement.classList.remove('in-xr');
      if (snapshot) {
        snapshot.parent.add(weapon);
        weapon.position.copy(snapshot.position); weapon.quaternion.copy(snapshot.quaternion);
        weapon.visible = snapshot.visible;
        for (const [hand, visible] of snapshot.hands) hand.visible = visible;
        for (const [object, mask] of snapshot.layers) object.layers.mask = mask;
        for (const [light, visible] of snapshot.lights) light.visible = visible;
        for (const [texture, anisotropy] of snapshot.textures) { texture.anisotropy = anisotropy; texture.needsUpdate = true; }
        renderer.shadowMap.enabled = snapshot.shadows;
        renderer.shadowMap.needsUpdate = true;
        renderer.toneMapping = snapshot.toneMapping;
        renderer.toneMappingExposure = snapshot.exposure;
        g.ground.setRain?.(snapshot.rain);
        g.ground.setReflections?.(snapshot.reflections);
        Object.assign(g.quality, snapshot.quality);
        g.render.stats = snapshot.stats;
        input.mode = snapshot.mode;
        snapshot = null;
      }
      xr.session = null;
      resetTracking();
      g.render.resize();
      panel.querySelector('button').textContent = 'ENTER VR';
      panel.querySelector('#xr-status').textContent = 'VR ended. Desktop play is paused; resume from the menu.';
    }

    function loseFocus() {
      xr.focused = false; xr.poseValid = false;
      controls.reset(); input.fire = input.ads = false;
      if (g.game.state === 'playing') g.game.pause();
      resetTracking();
    }
    function resetTracking() {
      trackingBaseline = false; headingBaseline = false;
      controls.reset(); previousPlayerPos.copy(g.player.pos);
      resetSupport();
    }
    function resetReferenceSpace() {
      referenceHeight = null;
      physicalCrouch = false;
      seatedLift = 0;
      resetTracking();
    }
    function controller(handedness) {
      return hands.find(hand => hand.source?.handedness === handedness && hand.source.gamepad && !hand.source.hand);
    }
    function gunHand() { return controller(xr.dominantHand); }
    function mountWeapon() {
      if (!xr.active) return;
      const gun = gunHand();
      if (gun && weapon.parent !== gun.ray) {
        gun.ray.add(weapon);
        resetSupport();
      }
      for (const hand of hands) hand.body.visible = hand !== gun;
    }
    function resetSupport() {
      twoHanded = supportClaimed = false;
      if (xr.active && weapon.parent === gunHand()?.ray) {
        weapon.position.copy(weaponRest);
        weapon.quaternion.identity();
      }
    }

    function updateWeaponPose(dt, gun, enabled) {
      if (!gun || weapon.parent !== gun.ray) return;
      const off = controller(xr.dominantHand === 'right' ? 'left' : 'right');
      const squeezing = controls.down('support');
      if (!squeezing) supportClaimed = false;

      supportRotation.identity();
      const wasTwoHanded = twoHanded;
      twoHanded = false;
      if (enabled && squeezing && off?.grip.visible) {
        gun.ray.worldToLocal(off.grip.getWorldPosition(supportPoint));
        supportAxis.subVectors(supportPoint, rearGripAtRest);
        // Allow more travel after attachment. Keep the hand out in front so
        // crossed hands or a tracking glitch cannot flip the aim direction.
        const reach = wasTwoHanded ? 0.30 : 0.18;
        if (supportAxis.z < -0.14 && supportPoint.distanceToSquared(foregripAtRest) < reach * reach) {
          twoHanded = supportClaimed = true;
          supportRotation.setFromUnitVectors(gripAxis, supportAxis.normalize());
          if (!wasTwoHanded) pulse(off.source.handedness, 0.24, 35);
        }
      }

      // Blend the correction in dominant-controller space to retain wrist roll.
      // This pose is set before weapon.update, so the shot and barrel agree.
      weapon.quaternion.slerp(supportRotation, 1 - Math.exp(-24 * dt));
      weapon.position.copy(rearGrip).applyQuaternion(weapon.quaternion).negate().add(rearGripAtRest);
    }

    function beforeFrame(dt, frame) {
      if (!xr.active || !frame) return;
      const space = renderer.xr.getReferenceSpace();
      const pose = space && frame.getViewerPose(space);
      xr.poseValid = !!pose;
      if (!pose) {
        trackingBaseline = false; controls.reset();
        if (g.game.state === 'playing') g.game.pause();
        return;
      }
      head.copy(pose.transform.position);
      headRotation.copy(pose.transform.orientation);
      if (referenceHeight === null) {
        referenceHeight = head.y;
        if (panel.querySelector('#xr-seated').checked) seatedLift = Math.max(0, 1.65 - head.y);
      }
      referenceHeight = Math.max(referenceHeight, head.y);
      physicalCrouch = referenceHeight - head.y >= (physicalCrouch ? 0.25 : 0.35);
      if (!headingBaseline) {
        direction.set(0, 0, -1).applyQuaternion(headRotation);
        yaw = g.player.yaw - Math.atan2(-direction.x, -direction.z);
        headingBaseline = true;
      }
      // A restart/rescue is a virtual teleport: don't replay tracking deltas across it.
      if (previousPlayerPos.distanceToSquared(g.player.pos) > 9) trackingBaseline = false;
      if (trackingBaseline) {
        physicalDelta.subVectors(head, lastHead); physicalDelta.y = 0;
        const displacement = physicalDelta.lengthSq();
        if (displacement > 0 && displacement < 0.25) {
          physicalDelta.applyAxisAngle(up, yaw);
          const feetY = g.player.pos.y;
          g.physics.moveCapsule(g.player.pos, physicalDelta, 1, 0.32, physicalCrouch || g.player.crouching ? 1 : 1.8, g.player.onGround);
          // Physics owns vertical movement; physical crouching changes eye height only.
          g.player.pos.y = feetY;
        }
      }
      lastHead.copy(head); trackingBaseline = true;
      updatePlayerCamera();
      // Foveation can change during a session; framebuffer scale cannot.
      if (dt > 0 && dt < 0.1 && xr.focused) {
        frameMs = frameMs ? frameMs * 0.96 + dt * 1000 * 0.04 : dt * 1000;
        qualityTime += dt;
        if (dt * 1000 > 1000 / (xr.session.frameRate || profile.hz) * 1.25) slowFrames++;
        if (qualityTime > 3) {
          if (slowFrames > 25 && foveation < 1) { foveation = Math.min(1, foveation + 0.1); renderer.xr.setFoveation(foveation); }
          slowFrames = 0; qualityTime = 0;
        }
      }
    }

    function updatePlayerCamera() {
      if (!xr.active) return;
      offset.set(head.x, 0, head.z).applyAxisAngle(up, yaw);
      rig.position.set(g.player.pos.x - offset.x, g.player.pos.y + seatedLift - crouchDrop, g.player.pos.z - offset.z);
      rig.rotation.set(0, yaw, 0);
      rig.updateMatrixWorld(true);
      if (renderer.xr.isPresenting && xr.poseValid) {
        renderer.xr.updateCamera(trackedCamera);
        trackedCamera.updateMatrixWorld(true);
        trackedCamera.matrixWorld.decompose(g.camera.position, g.camera.quaternion, offset);
        g.camera.updateMatrixWorld(true);
        g.player.eye.copy(g.camera.position);
        g.camera.getWorldDirection(g.player.forward);
        if (Math.hypot(g.player.forward.x, g.player.forward.z) > 0.01) g.player.yaw = Math.atan2(-g.player.forward.x, -g.player.forward.z);
        g.player.pitch = Math.asin(Math.max(-1, Math.min(1, g.player.forward.y)));
      }
    }

    function aim(origin, rayDirection) {
      weapon.updateWorldMatrix(true, false);
      weapon.getWorldQuaternion(worldRotation);
      rayDirection.applyQuaternion(worldRotation).normalize();
      g.weapon.muzzleWorld(origin);
      // Prevent a muzzle pushed through cover from bypassing the collision surface.
      toMuzzle.subVectors(origin, g.player.eye);
      const distance = toMuzzle.length();
      if (distance > 0.01) {
        toMuzzle.multiplyScalar(1 / distance);
        const wall = g.physics.raycast(g.player.eye, toMuzzle, distance);
        if (wall) origin.copy(wall.point).addScaledVector(toMuzzle, -0.025);
      }
    }

    function outOfAmmo() {
      return g.weapon.ammo <= 0 && g.weapon.reserve <= 0;
    }

    function spawnHint() {
      if (!spawn) return '';
      const x = spawn.x - g.player.pos.x, z = spawn.z - g.player.pos.z;
      const { forward } = g.player;
      const angle = Math.atan2(z * forward.x - x * forward.z, x * forward.x + z * forward.z);
      const bearing = Math.abs(angle) < Math.PI / 8 ? 'ahead' : Math.abs(angle) > Math.PI * 0.8 ? 'behind' : angle > 0 ? 'right' : 'left';
      const distance = Math.round(g.player.pos.distanceTo(spawn));
      return `Return to spawn · ${distance} m ${bearing} · ${RESUPPLY_ROUNDS} rounds`;
    }

    function afterFrame(dt) {
      if (!xr.active) return;
      const crouchTarget = input.crouch && !physicalCrouch ? 0.6 : 0;
      crouchDrop += (crouchTarget - crouchDrop) * Math.min(1, dt * 14);
      updatePlayerCamera();
      previousPlayerPos.copy(g.player.pos);
      const playing = g.game.state === 'playing';
      if (playing && xr.focused && xr.poseValid && g.player.alive && spawn && outOfAmmo()
        && g.player.pos.distanceToSquared(spawn) <= RESUPPLY_RADIUS ** 2) {
        g.weapon.addAmmo(RESUPPLY_ROUNDS);
        g.hud.message(`Resupplied: ${RESUPPLY_ROUNDS} rounds. Reload to continue.`, 4);
        hudTime = 0;
      }
      const gun = gunHand();
      reticle.visible = playing && xr.focused && xr.poseValid && !!gun?.ray.visible;
      weapon.visible = g.player.alive && !!gun?.ray.visible && xr.poseValid;
      aimTime -= dt;
      if (reticle.visible && aimTime <= 0) {
        aimTime = 1 / 30;
        direction.set(0, 0, -1); aim(muzzle, direction);
        const wall = g.physics.raycast(muzzle, direction, 70);
        const enemy = g.enemies.raycast(muzzle, direction, wall?.dist || 70);
        const hit = enemy || wall;
        const distance = hit?.dist || 35;
        reticle.position.copy(muzzle).addScaledVector(direction, distance);
        reticle.scale.setScalar(Math.max(0.008, Math.min(0.07, distance * 0.0017)));
        reticle.material.color.setHex(performance.now() < flashUntil ? 0xffffff : 0xffc977);
      }
      hud.position.set(0, playing ? -0.48 : -0.03, -1.45).applyQuaternion(g.camera.quaternion).add(g.camera.position);
      hud.quaternion.copy(g.camera.quaternion);
      hudTime -= dt;
      if (hudTime <= 0 || previousState !== g.game.state) {
        hudTime = 0.1; previousState = g.game.state;
        drawHUD(); updateMarkers();
      }
    }

    function drawHUD() {
      const now = performance.now(), state = g.game.state;
      ctx.clearRect(0, 0, 1024, 384);
      ctx.fillStyle = 'rgba(11,13,15,.84)'; ctx.fillRect(0, 0, 1024, 384);
      ctx.fillStyle = g.player.health < 30 ? '#ff7050' : '#ffb347'; ctx.fillRect(0, 0, 5, 384);
      ctx.textBaseline = 'top'; ctx.fillStyle = '#ffb347'; ctx.font = 'bold 30px sans-serif';
      ctx.fillText('SALTLINE / ' + (state === 'playing' ? 'UPLINK' : state.toUpperCase()), 28, 18);
      ctx.fillStyle = '#e8e4da'; ctx.font = 'bold 42px sans-serif';
      if (state === 'playing') {
        const { ammo, reserve } = g.weapon;
        ctx.fillText('HP ' + Math.ceil(g.player.health), 28, 60);
        const empty = outOfAmmo();
        if (empty) ctx.fillStyle = '#ffb347';
        ctx.fillText(empty ? 'No more bullets' : ammo + ' / ' + reserve, 310, 60);
        ctx.fillStyle = '#e8e4da';
        ctx.font = '30px sans-serif';
        const run = g.game.run;
        wrap(status || (run.allCut ? 'Get to the boat' : 'Cut the three uplink relays'), 28, 117, 960, 37, 2);
        ctx.fillStyle = '#ffb347';
        let line = g.weapon.state === 'reloading' ? 'RELOADING…' : 'RELAYS ' + run.cut + ' / ' + run.relays.length;
        if (prompt) line = 'HOLD OFF-HAND TRIGGER: ' + prompt;
        wrap(line, 28, 198, 960, 34, 2);
        if (prompt) {
          ctx.fillStyle = '#3b4246'; ctx.fillRect(28, 270, 960, 5);
          ctx.fillStyle = '#ffb347'; ctx.fillRect(28, 270, 960 * Math.max(0, Math.min(1, promptProgress)), 5);
        }
        ctx.fillStyle = '#e8e4da'; ctx.font = '25px sans-serif';
        const help = 'Lower the weapon and hold down the forward movement stick to sprint. Grip the foregrip to steady aim.';
        const hint = twoHanded ? 'Two-handed grip' : 'Lower face button jumps · Upper face button reloads';
        const guidance = empty && spawn ? spawnHint() : now < messageUntil ? message : now - startedAt < 14000 ? help : hint;
        wrap(guidance, 28, 282, 960, 31, 3);
      } else {
        ctx.fillText(state === 'dead' ? 'SIGNAL LOST' : state === 'complete' ? 'EXTRACTION COMPLETE' : 'PAUSED', 28, 74);
        ctx.font = '32px sans-serif';
        wrap(state === 'paused' ? 'Weapon trigger: resume\nWeapon upper face button: exit VR\nOff-hand upper face button: resume' : 'Release, then pull the weapon trigger to redeploy.', 28, 153, 960, 46, 4);
      }
      texture.needsUpdate = true;
    }
    function wrap(text, x, y, width, spacing, lines) {
      const paragraphs = String(text || '').split('\n');
      let count = 0;
      for (const paragraph of paragraphs) {
        let line = '';
        for (const word of paragraph.split(/\s+/)) {
          const next = line ? line + ' ' + word : word;
          if (ctx.measureText(next).width > width && line) {
            ctx.fillText(line, x, y + count++ * spacing); line = word;
            if (count >= lines) return;
          } else line = next;
        }
        ctx.fillText(line, x, y + count++ * spacing);
        if (count >= lines) return;
      }
    }

    function updateMarkers() {
      // Guide the next relay in A/B/C order without restricting objective progress.
      const nextRelay = g.game.run.relays.filter(relay => !relay.cut)
        .sort((a, b) => a.short.localeCompare(b.short))[0];
      const targets = g.game.run.allCut && g.level.extraction
        ? [{ pos: g.level.extraction.pos, text: 'BOAT' }]
        : nextRelay ? [{ pos: nextRelay.o.pos, text: nextRelay.short }] : [];
      while (labels.length < targets.length) {
        const c = document.createElement('canvas'); c.width = 512; c.height = 128;
        const map = new T.CanvasTexture(c);
        map.colorSpace = T.SRGBColorSpace;
        map.generateMipmaps = true;
        map.minFilter = T.LinearMipmapLinearFilter;
        const mesh = new T.Sprite(new T.SpriteMaterial({
          map, sizeAttenuation: false, depthTest: false, depthWrite: false, toneMapped: false,
          transparent: true, opacity: 0.85
        }));
        mesh.name = 'XR objective marker';
        mesh.renderOrder = 900;
        // Keep a fixed angular size, 25% smaller than the original panel.
        mesh.scale.set(0.12, 0.03, 1);
        mesh.frustumCulled = false;
        g.scene.add(mesh);
        labels.push({ context: c.getContext('2d'), mesh, map, last: '' });
      }
      labels.forEach((label, index) => {
        const target = targets[index];
        label.mesh.visible = !!target && g.game.state === 'playing';
        if (!target) return;
        const distance = Math.round(g.player.pos.distanceTo(target.pos));
        label.mesh.visible &&= distance > 2;
        label.mesh.position.copy(target.pos); label.mesh.position.y += 2.3;
        const text = `${target.text} : ${distance}m`;
        if (label.last === text) return;
        label.last = text;
        const c = label.context;
        c.fillStyle = '#0b0d0f'; c.fillRect(0, 0, 512, 128);
        c.fillStyle = '#ffc977'; c.font = 'bold 76px system-ui, sans-serif';
        c.textAlign = 'center'; c.textBaseline = 'middle';
        c.fillText(text, 256, 64, 464);
        label.map.needsUpdate = true;
      });
    }

    function render(dt) {
      renderer.info.reset();
      g.render.lightPool.update(dt);
      const uniforms = g.render.sky?.material?.uniforms;
      if (uniforms?.uTime) uniforms.uTime.value = g.time.t;
      renderer.toneMapping = T.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 0.6 * g.render.exposure;
      renderer.clear();
      renderer.render(g.scene, trackedCamera);
    }
    function pulse(handedness, strength, milliseconds) {
      if (!xr.active || !xr.focused) return;
      const source = Array.from(xr.session.inputSources).find(source => source.handedness === handedness);
      const actuator = source?.gamepad?.hapticActuators?.[0];
      if (actuator?.pulse) {
        try { const result = actuator.pulse(strength, milliseconds); result?.catch?.(() => {}); } catch {}
      }
    }
  }

  window.SaltlineXR = { attach };
})();
