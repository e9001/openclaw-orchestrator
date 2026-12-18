// Block pinch zoom on iPhone. iOS Safari ignores user-scalable=no in the viewport tag; WebKit's gesture* events still let a page cancel it.
for (const t of ['gesturestart', 'gesturechange', 'gestureend']) document.addEventListener(t, e => e.preventDefault(), { passive: false });
