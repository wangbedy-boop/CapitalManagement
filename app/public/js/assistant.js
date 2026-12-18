// js/assistant.js — 内嵌智能助手聊天面板（前端；对话记忆存服务端、按用户隔离）
import { post, get } from './api.js';

let initialized = false;
let sending = false;

function $id(id) { return document.getElementById(id); }

function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
    .replace(/\n/g, '<br>');
}

function appendMsg(role, html) {
  const body = $id('assistant-body');
  if (!body) return;
  const div = document.createElement('div');
  div.className = 'chat-msg ' + role;
  div.innerHTML = html;
  body.appendChild(div);
  body.scrollTop = body.scrollHeight;
  return div;
}

function clearUi() {
  const body = $id('assistant-body');
  if (body) body.innerHTML = '';
}

async function send() {
  const input = $id('assistant-input');
  const btn = $id('assistant-send');
  const text = (input.value || '').trim();
  if (!text || sending) return;
  sending = true;
  btn.disabled = true;
  appendMsg('user', escHtml(text));
  input.value = '';
  const thinking = appendMsg('assistant', '思考中…');
  try {
    let r = await post('/api/assistant/chat', { message: text });
    if (r.needs_confirm) {
      thinking.remove();
      const ops = (r.write_ops || []).map((o) => o.tool).join('、');
      if (confirm('助手将执行写操作：' + ops + '。\n确认继续吗？')) {
        const t2 = appendMsg('assistant', '执行中…');
        r = await post('/api/assistant/chat', { message: text, confirm: true });
        t2.remove();
        appendMsg('assistant', escHtml(r.answer || '（无回答）'));
      } else {
        appendMsg('assistant', '已取消本次操作。');
      }
    } else {
      thinking.remove();
      appendMsg('assistant', escHtml(r.answer || '（无回答）'));
    }
  } catch (err) {
    thinking.remove();
    appendMsg('assistant', escHtml('出错了：' + (err.message || err)));
  } finally {
    sending = false;
    btn.disabled = false;
  }
}

async function clearChat() {
  clearUi();
  try { await post('/api/assistant/clear', {}); } catch {}
}

// 登录后恢复当前用户自己的对话历史
export async function loadAssistantHistory() {
  try {
    const d = await get('/api/assistant/history');
    clearUi();
    for (const m of (d.history || [])) {
      appendMsg(m.role === 'user' ? 'user' : 'assistant', escHtml(m.content || ''));
    }
  } catch { clearUi(); }
}

// 退出登录时清空界面（避免下一位登录者看到上一位的对话）
export function resetAssistant() {
  clearUi();
}

export function setAssistantVisible(v) {
  const btn = $id('assistant-toggle');
  const panel = $id('assistant-panel');
  if (btn) btn.hidden = !v;
  if (panel && !v) panel.hidden = true;
}

export function initAssistant() {
  if (initialized) return;
  initialized = true;
  const btn = $id('assistant-toggle');
  const panel = $id('assistant-panel');
  const close = $id('assistant-close');
  const clear = $id('assistant-clear');
  const sendBtn = $id('assistant-send');
  const input = $id('assistant-input');
  if (!btn || !panel) return;
  btn.onclick = () => {
    panel.hidden = !panel.hidden;
    if (!panel.hidden) input.focus();
  };
  close.onclick = () => { panel.hidden = true; };
  if (clear) clear.onclick = clearChat;
  sendBtn.onclick = send;
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); send(); }
  });
}
