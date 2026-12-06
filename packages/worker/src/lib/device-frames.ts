/**
 * Device frames for the presentation showcase: pure CSS, generic hardware (no
 * brand marks). Dimensions are CSS pixels of the visible screen; the frame adds
 * its bezel around it and the shell scales the whole device down to fit.
 */

export type FramedDevice = 'mobile' | 'tablet' | 'desktop';

export interface DeviceSpec {
  /** Screen width in CSS pixels (portrait for handhelds). */
  width: number;
  height: number;
}

export const DEVICE_SPECS: Readonly<Record<FramedDevice, Readonly<DeviceSpec>>> = Object.freeze({
  mobile: Object.freeze({ width: 390, height: 844 }),
  tablet: Object.freeze({ width: 820, height: 1180 }),
  desktop: Object.freeze({ width: 1440, height: 900 }),
});

/** Narrowest desktop browser window shown when 1440 does not fit at full size. */
export const DESKTOP_MIN_WIDTH = 1280;

/**
 * Frame markup. One stable element tree serves every mode so switching device
 * never re-parents (and therefore never reloads) the iframe.
 */
export function deviceFrameMarkup(iframe: string, address: string, secure: boolean): string {
  const lock = secure
    ? '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M5 7V5a3 3 0 0 1 6 0v2" fill="none" stroke="currentColor" stroke-width="1.5"/><rect x="3.5" y="7" width="9" height="6.5" rx="1.5" fill="currentColor"/></svg>'
    : '';
  return `<div class="device" id="vs-device">
  <span class="hw hw-l1" aria-hidden="true"></span><span class="hw hw-l2" aria-hidden="true"></span><span class="hw hw-l3" aria-hidden="true"></span><span class="hw hw-r1" aria-hidden="true"></span>
  <div class="bezel">
    <div class="winbar" aria-hidden="true">
      <span class="dots"><i></i><i></i><i></i></span>
      <span class="address">${lock}<span id="vs-address">${address}</span></span>
      <span class="dots dots-spacer"></span>
    </div>
    <span class="camera" aria-hidden="true"></span>
    <div class="screen">${iframe}</div>
  </div>
</div>`;
}

export const DEVICE_FRAME_CSS = `
.device{position:absolute;left:50%;top:var(--vs-cy,50%);transform:translate(-50%,-50%) scale(var(--vs-s,1));transform-origin:50% 50%;--sw:${DEVICE_SPECS.mobile.width}px;--sh:${DEVICE_SPECS.mobile.height}px}
.bezel{position:relative;background:var(--hw-body);isolation:isolate}
.screen{position:relative;width:var(--sw);height:var(--sh);overflow:hidden;background:var(--screen-bg)}
.screen iframe{display:block;width:100%;height:100%;border:0;background:var(--screen-bg)}
.winbar,.camera,.hw{display:none}

/* Phone: thin uniform bezel, polished rim, punch-hole camera, side keys. */
[data-mode=mobile] .bezel{padding:13px;border-radius:60px;box-shadow:inset 0 0 0 1.5px var(--hw-rim),inset 0 0 0 4px var(--hw-body),inset 0 0 0 5px rgba(255,255,255,.05),0 0 0 1px var(--hw-edge),var(--device-shadow)}
[data-mode=mobile] .screen{border-radius:47px}
[data-mode=mobile] .camera{display:block;position:absolute;z-index:2;top:24px;left:50%;width:11px;height:11px;margin-left:-5.5px;border-radius:50%;background:radial-gradient(circle at 38% 35%,#3a4256 0,#11131a 45%,#050506 70%);box-shadow:0 0 0 1.5px #050506}
[data-mode=mobile] .hw{display:block;position:absolute;width:4px;border-radius:2px;background:linear-gradient(90deg,var(--hw-key-a),var(--hw-key-b))}
[data-mode=mobile] .hw-l1{left:-3px;top:150px;height:32px}
[data-mode=mobile] .hw-l2{left:-3px;top:210px;height:62px}
[data-mode=mobile] .hw-l3{left:-3px;top:286px;height:62px}
[data-mode=mobile] .hw-r1{right:-3px;top:236px;height:98px}

/* Tablet: wider even bezel, camera in the bezel, follows the rotation. */
[data-mode=tablet] .bezel{padding:22px;border-radius:44px;box-shadow:inset 0 0 0 1.5px var(--hw-rim),inset 0 0 0 4px var(--hw-body),0 0 0 1px var(--hw-edge),var(--device-shadow)}
[data-mode=tablet] .screen{border-radius:22px}
[data-mode=tablet] .camera{display:block;position:absolute;top:8px;left:50%;width:7px;height:7px;margin-left:-3.5px;border-radius:50%;background:radial-gradient(circle at 38% 35%,#3a4256 0,#0b0c10 60%)}
[data-mode=tablet][data-rotated] .camera{top:50%;left:8px;margin:-3.5px 0 0}

/* Desktop: neutral browser window. */
[data-mode=desktop] .bezel{border-radius:12px;overflow:hidden;background:var(--win-bar);box-shadow:0 0 0 1px var(--win-edge),var(--device-shadow)}
[data-mode=desktop] .winbar{display:flex;align-items:center;gap:12px;height:44px;padding:0 16px;background:var(--win-bar);border-bottom:1px solid var(--win-edge)}
[data-mode=desktop] .dots{display:flex;gap:8px;flex:0 0 64px}
[data-mode=desktop] .dots i{width:12px;height:12px;border-radius:50%;background:var(--win-dot)}
[data-mode=desktop] .dots-spacer{visibility:hidden}
[data-mode=desktop] .address{flex:1 1 auto;display:flex;align-items:center;justify-content:center;gap:7px;max-width:560px;height:28px;margin:0 auto;padding:0 14px;border-radius:8px;background:var(--win-field);color:var(--win-text);font-size:13px;letter-spacing:.01em;white-space:nowrap;overflow:hidden}
[data-mode=desktop] .address span{overflow:hidden;text-overflow:ellipsis}
[data-mode=desktop] .address svg{flex:none;opacity:.6}

/* Full screen and direct (no frame) modes. */
[data-mode=full] .device,[data-mode=bare] .device{left:0;top:0;transform:none;width:100%;height:100%}
[data-mode=full] .screen,[data-mode=bare] .screen{width:100vw;height:100vh;height:100dvh}
`;
