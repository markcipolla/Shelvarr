/**
 * React testing setup with jsdom
 */

import { JSDOM } from 'jsdom';
import React from 'react';
import ReactDOM from 'react-dom';

// Setup jsdom environment for React testing
const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
  url: 'http://localhost:3000',
  pretendToBeVisual: true,
});

global.window = dom.window as any;
global.document = dom.window.document;
Object.defineProperty(global, 'navigator', {
  value: dom.window.navigator,
  writable: true,
  configurable: true,
});
global.HTMLElement = dom.window.HTMLElement;
global.HTMLInputElement = dom.window.HTMLInputElement;
global.MouseEvent = dom.window.MouseEvent;
global.KeyboardEvent = dom.window.KeyboardEvent;

// Make React available globally
(global as any).React = React;
(global as any).ReactDOM = ReactDOM;

// waitFor/findBy give up after 1s by default, which the self-hosted CI runner
// overshoots under load. Imported dynamically so it loads after the jsdom
// globals above — a static import would bind `screen` before `document` exists.
const { configure } = await import('@testing-library/react');
configure({ asyncUtilTimeout: 5000 });
