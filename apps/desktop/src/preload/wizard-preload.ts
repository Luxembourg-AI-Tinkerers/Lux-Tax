import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('luxtaxWizard', {
  getContext: () => ipcRenderer.invoke('wizard:get-context'),
  detectLmStudio: (port: number) => ipcRenderer.invoke('wizard:detect-lmstudio', port),
  runSetup: (payload: unknown) => ipcRenderer.invoke('wizard:run-setup', payload),
  launchApp: () => ipcRenderer.invoke('wizard:launch-app'),
  onProgress: (listener: (event: unknown) => void) => {
    const wrapped = (_ipcEvent: unknown, payload: unknown) => listener(payload);
    ipcRenderer.on('wizard:progress', wrapped);
    return () => {
      ipcRenderer.removeListener('wizard:progress', wrapped);
    };
  },
});
