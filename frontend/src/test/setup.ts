import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach, beforeAll } from 'vitest';

if (typeof globalThis.DOMMatrix === 'undefined') {
  class PolyfillDOMMatrix {
    a = 1;
    b = 0;
    c = 0;
    d = 1;
    e = 0;
    f = 0;
    constructor(init?: number[] | string) {
      if (Array.isArray(init) && init.length >= 6) {
        [this.a, this.b, this.c, this.d, this.e, this.f] = init;
      }
    }
    multiplySelf() {
      return this;
    }
    translateSelf(tx = 0, ty = 0) {
      this.e += tx;
      this.f += ty;
      return this;
    }
    scaleSelf(sx = 1, sy = sx) {
      this.a *= sx;
      this.d *= sy;
      return this;
    }
  }
  (globalThis as unknown as { DOMMatrix: unknown }).DOMMatrix = PolyfillDOMMatrix;
}

beforeAll(() => {
  if (typeof HTMLCanvasElement !== 'undefined') {
    HTMLCanvasElement.prototype.getContext = function getContext(
      this: HTMLCanvasElement,
      contextId: string,
    ) {
      if (contextId !== '2d') {
        return null;
      }
      const noop = () => undefined;
      return {
        canvas: this,
        save: noop,
        restore: noop,
        scale: noop,
        rotate: noop,
        translate: noop,
        transform: noop,
        setTransform: noop,
        resetTransform: noop,
        getTransform: () => new DOMMatrix(),
        clearRect: noop,
        fillRect: noop,
        strokeRect: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: noop,
        lineTo: noop,
        bezierCurveTo: noop,
        quadraticCurveTo: noop,
        arc: noop,
        rect: noop,
        clip: noop,
        fill: noop,
        stroke: noop,
        fillText: noop,
        strokeText: noop,
        drawImage: noop,
        createImageData: (w = 1, h = 1) => ({
          data: new Uint8ClampedArray(Math.max(1, w) * Math.max(1, h) * 4),
          width: w,
          height: h,
        }),
        getImageData: (_x = 0, _y = 0, w = 1, h = 1) => {
          void _x;
          void _y;
          return {
            data: new Uint8ClampedArray(Math.max(1, w) * Math.max(1, h) * 4),
            width: w,
            height: h,
          };
        },
        putImageData: noop,
        measureText: (text: string) => ({
          width: text.length * 6,
          actualBoundingBoxAscent: 8,
          actualBoundingBoxDescent: 2,
          fontBoundingBoxAscent: 10,
          fontBoundingBoxDescent: 2,
        }),
        createLinearGradient: () => ({ addColorStop: noop }),
        createRadialGradient: () => ({ addColorStop: noop }),
        createPattern: () => null,
        setLineDash: noop,
        getLineDash: () => [],
      } as unknown as CanvasRenderingContext2D;
    } as typeof HTMLCanvasElement.prototype.getContext;
  }

  if (typeof HTMLDialogElement !== 'undefined') {
    if (!HTMLDialogElement.prototype.showModal) {
      HTMLDialogElement.prototype.showModal = function showModal() {
        this.setAttribute('open', '');
      };
    }
    if (!HTMLDialogElement.prototype.close) {
      HTMLDialogElement.prototype.close = function close() {
        this.removeAttribute('open');
      };
    }
  }
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  delete document.documentElement.dataset.theme;
  window.history.replaceState(null, '', '/');
});
