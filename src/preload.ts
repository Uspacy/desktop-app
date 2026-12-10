import { contextBridge, ipcRenderer } from 'electron';

// "Sign in with Google" runs in the main process; the page only gets the auth API's answer as {status, body, error?}
contextBridge.exposeInMainWorld('uspacyDesktop', {
	googleSignIn: () => ipcRenderer.invoke('google-sign-in'),
});

// Send notification to main process (uses native Electron Notification)
window.addEventListener('showNotification', (e: CustomEvent<{ title: string; body: string; icon?: string; data?: unknown }>) => {
	ipcRenderer.send('show-notification', e.detail);
});

// Receive notification click from main process
ipcRenderer.on('notification-clicked', (_, data: unknown) => {
	const event = new CustomEvent('desktopNotificationClick', { detail: data });
	window.dispatchEvent(event);
});

// Badge count
window.addEventListener('setBadgeCount', (e: CustomEvent) => {
	const { count = 0 } = e.detail;
	ipcRenderer.send('update-badge', count);
});
