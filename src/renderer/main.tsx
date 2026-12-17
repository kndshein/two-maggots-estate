import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';
// The threads' styles (ME-224): the majordomo's chat uses them as well as the thread panel.
import './styles-threads.css';
import './theme';

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
