import { contextBridge } from 'electron';

function readArg(prefix: string): string | undefined {
  const entry = process.argv.find((arg) => arg.startsWith(prefix));
  return entry ? entry.slice(prefix.length) : undefined;
}

contextBridge.exposeInMainWorld('__LUXTAX_DESKTOP__', {
  isDesktop: true,
  apiBaseUrl: readArg('--luxtax-api-url=') ?? 'http://localhost:13000',
  appVersion: readArg('--luxtax-version=') ?? '0.2.12',
  ocrEnabled: readArg('--luxtax-ocr=') === '1',
  lmStudioEnabled: readArg('--luxtax-lmstudio=') === '1',
});
