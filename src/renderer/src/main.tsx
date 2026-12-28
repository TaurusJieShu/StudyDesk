import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/tokens.css';
import './styles/app.css';
import './styles/practice-v2.css';
import './styles/practice-v2-focus.css';
import { WorkbenchPage } from './pages/WorkbenchPage';

const container = document.getElementById('root');
if (!container) {
  throw new Error('missing #root');
}

createRoot(container).render(
  <StrictMode>
    <WorkbenchPage />
  </StrictMode>
);
