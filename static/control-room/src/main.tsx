import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { initializeBridgeContext } from './bridge/forgeBridgeClient';
import './styles/tokens.css';

async function bootstrapControlRoom(): Promise<void> {
  const runtimeContext = await initializeBridgeContext();
  const container = document.getElementById('root');
  if (!container) {
    throw new Error('Missing #root mount container for InterlockForge Control Room.');
  }
  const root = createRoot(container);
  root.render(
    <React.StrictMode>
      <App runtimeContext={runtimeContext} />
    </React.StrictMode>
  );
}

void bootstrapControlRoom();
