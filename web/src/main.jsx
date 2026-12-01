import React from 'react';
import { createRoot } from 'react-dom/client';
import MvpDashboard from './MvpDashboard.jsx';

const rootElement = document.getElementById('root');

if (!rootElement) {
  throw new Error('SteelTrust root element (#root)을 찾을 수 없습니다.');
}

createRoot(rootElement).render(
  <React.StrictMode>
    <MvpDashboard />
  </React.StrictMode>
);
