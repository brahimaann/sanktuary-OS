import React from 'react';
import ReactDOM from 'react-dom/client';
import { ClerkProvider } from '@clerk/react';
import App from './App';
import './styles/system.css';
import { FONT } from './apps/fileTypes';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ClerkProvider
      publishableKey={import.meta.env.VITE_CLERK_PUBLISHABLE_KEY}
      // Clerk's own dialogs (account settings) dressed as Win98: square corners, system font, navy highlights
      appearance={{
        variables: {
          borderRadius: '0px',
          fontFamily: FONT,
          colorPrimary: '#000',
          colorBackground: '#fff',
          colorForeground: '#000000',
          colorInput: '#ffffff',
        },
        elements: {
          card: { border: '2px outset #ffffff', boxShadow: '2px 2px 0 #000' },
          modalContent: { border: '2px outset #ffffff', boxShadow: '2px 2px 0 #000' },
          formButtonPrimary: { boxShadow: 'none', border: '2px outset #ffffff' },
        },
      }}
    >
      <App />
    </ClerkProvider>
  </React.StrictMode>,
);

// Zoom stays on (pinch, Ctrl +/-, Ctrl + wheel) so people can read small pixel text.
// The world map and the drawing canvas keep their own pinch/wheel zoom: there the page doesn't zoom too.
const ownZoom = (t: EventTarget | null) => t instanceof Element && t.closest('.ppls-map-container, .sk-canvas');
window.addEventListener('wheel', (e) => (e.ctrlKey || e.metaKey) && ownZoom(e.target) && e.preventDefault(), { passive: false });
document.addEventListener('touchstart', (e) => e.touches.length > 1 && ownZoom(e.target) && e.preventDefault(), { passive: false });

// Clickable rows, menu items and icons that aren't real <button>s: Enter or Space works like a click
// (and Enter opens anything that normally opens on double-click, marked data-dblopen).
const KEY_CLICK = '[role="button"]:not(button), [role="menuitem"]:not(button), tr[tabindex], th[tabindex]';
document.addEventListener('keydown', (e) => {
  const el = e.target as HTMLElement;
  if ((e.key !== 'Enter' && e.key !== ' ') || e.repeat || !el.matches?.(KEY_CLICK)) return;
  e.preventDefault();
  el.click();
  if (e.key === 'Enter' && el.hasAttribute('data-dblopen')) el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
});
