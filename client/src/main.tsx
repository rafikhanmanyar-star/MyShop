import React from 'react';
import ReactDOM from 'react-dom/client';
import { HashRouter, BrowserRouter } from 'react-router-dom';
import { initEdition } from './config/edition';
import { installSuppressNumberInputWheel } from './utils/suppressNumberInputWheel';
import '@fontsource-variable/plus-jakarta-sans';
import '@fontsource/jetbrains-mono/500.css';
import '@fontsource/jetbrains-mono/600.css';
import './index.css';

installSuppressNumberInputWheel();

const isElectron = window.location.protocol === 'file:';
const Router = isElectron ? HashRouter : BrowserRouter;

// The edition must be resolved before the app modules load: navigation, report registry and
// feature gates read it at import time (see config/edition.ts). Cloud builds resolve instantly.
async function boot() {
  await initEdition();
  const [{ default: App }, { AuthProvider }, { ThemeProvider }] = await Promise.all([
    import('./App'),
    import('./context/AuthContext'),
    import('./context/ThemeContext'),
  ]);

  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <Router>
        <AuthProvider>
          <ThemeProvider>
            <App />
          </ThemeProvider>
        </AuthProvider>
      </Router>
    </React.StrictMode>
  );
}

void boot();
