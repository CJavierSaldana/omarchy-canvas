// Keep File objects in this tab. A new service worker can request them after going idle.
let source;
navigator.serviceWorker?.addEventListener('message', (event) => {
  if (event.data?.type === 'omarchy-discover-image') {
    event.ports[0]?.postMessage(source || null);
  }
});

async function configure(value) {
  const worker = navigator.serviceWorker.controller;
  if (!worker) throw new Error('Reload this page to activate its image service worker.');
  const channel = new MessageChannel();
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('The image service worker did not reply.')), 15000);
      channel.port1.onmessage = ({ data }) => {
        clearTimeout(timer);
        if (data.ok) resolve();
        else reject(new Error(data.error || 'Could not select the image source.'));
      };
      worker.postMessage({ type: 'omarchy-set-image', source: value }, [channel.port2]);
    });
    source = value;
  } finally {
    channel.port1.close();
  }
}

export function setLocalImageFiles(files) {
  return configure({ files: Array.from(files) });
}

export function setImageSourceURL(base) {
  return configure({ base: String(base) });
}
