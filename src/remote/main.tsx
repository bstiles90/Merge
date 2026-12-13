import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BoothApp } from './BoothApp';
import '@fontsource-variable/inter/wght.css';
import '../ui/tokens.css';
import './booth.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BoothApp />
  </StrictMode>,
);
