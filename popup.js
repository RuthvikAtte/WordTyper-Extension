// popup.js — send start/stop commands to the content script
document.addEventListener('DOMContentLoaded', () => {
  const startBtn = document.getElementById('start');
  const stopBtn = document.getElementById('stop');
  const textEl = document.getElementById('text');
  const minSpeed = document.getElementById('minSpeed');
  const maxSpeed = document.getElementById('maxSpeed');

  async function sendMessageToActiveTab(message) {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tabs || !tabs[0]) {
      console.error('No active tab found');
      return;
    }
    chrome.tabs.sendMessage(tabs[0].id, message, async (resp) => {
      // Note: content script may not exist on some pages; debug
      if (chrome.runtime.lastError) {
        console.warn('Send message error:', chrome.runtime.lastError.message);
        // Try programmatic injection as a fallback, then resend once
        try {
          console.log('Attempting to inject content script into tab', tabs[0].id);
          await chrome.scripting.executeScript({
            target: { tabId: tabs[0].id, allFrames: true },
            files: ['content.js']
          });
          // Wait briefly for the content script to register its listener
          await new Promise((r) => setTimeout(r, 200));
          // Retry sending the message
          chrome.tabs.sendMessage(tabs[0].id, message, (resp2) => {
            if (chrome.runtime.lastError) {
              console.error('Retry send message error:', chrome.runtime.lastError.message);
            } else {
              console.log('Response from content (after inject):', resp2);
            }
          });
        } catch (e) {
          console.error('Injection failed', e);
        }
      } else {
        console.log('Response from content:', resp);
      }
    });
  }

  startBtn.addEventListener('click', async () => {
    const text = textEl.value || '';
    const min = parseInt(minSpeed.value, 10) || 40;
    const max = parseInt(maxSpeed.value, 10) || 180;
    const error = parseFloat(document.getElementById('errorRate').value) || 0;
    if (!text) return;
    console.log('Popup: start typing', { textLength: text.length, min, max, errorRate: error });
    await sendMessageToActiveTab({ command: 'start', text, minSpeed: min, maxSpeed: max, errorRate: error });
  });

  stopBtn.addEventListener('click', async () => {
    console.log('Popup: stop typing');
    await sendMessageToActiveTab({ command: 'stop' });
  });
});
