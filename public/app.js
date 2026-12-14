'use strict';
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
async function api(path, opts = {}) {
  const r = await fetch(path, { headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', ...opts });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || 'خطأ');
  return data;
}
// phone fields: digits, + and spaces only
document.querySelectorAll('input[type=tel]').forEach(inp => {
  inp.addEventListener('input', () => { inp.value = inp.value.replace(/[^\d+ ]/g, ''); });
});
// tabs
document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => {
  document.querySelectorAll('#tabs button').forEach(x => x.classList.toggle('active', x === b));
  ['book','mine','admin'].forEach(v => $('view-' + v).classList.toggle('hidden', v !== b.dataset.view));
  if (b.dataset.view === 'admin') checkMe();
});

// ---------- booking ----------
let currentBiz = null, selectedSlot = null;
async function loadBusinesses() {
  const list = await api('/api/businesses');
  $('businesses').innerHTML = list.length ? list.map(b => `
    <button class="biz" data-id="${b.id}"><b>${b.type === 'clinic' ? '🏥' : '💈'} ${esc(b.name)}</b>
    <span>${esc(b.address || '')}</span><br><span dir="ltr">${esc(b.phone)}</span>
    <br><span>${esc(b.open_time)} - ${esc(b.close_time)}</span></button>`).join('')
    : '<div class="empty">لا توجد محلات مسجلة بعد. صاحب محل؟ سجل من قسم الإدارة.</div>';
  document.querySelectorAll('.biz').forEach(el => el.onclick = () => openBiz(Number(el.dataset.id)));
}
async function openBiz(id) {
  currentBiz = await api('/api/businesses/' + id);
  $('booking-box').classList.remove('hidden');
  $('booking-title').textContent = 'حجز عند ' + currentBiz.name;
  $('sel-service').innerHTML = currentBiz.services.map(s =>
    `<option value="${s.id}">${esc(s.name)} — ${s.price_dzd} دج (${s.duration_min} د)</option>`).join('');
  $('staff-wrap').style.display = currentBiz.staff.length ? '' : 'none';
  $('sel-staff').innerHTML = currentBiz.staff.map(s =>
    `<option value="${s.id}">${esc(s.name)}${s.role ? ' (' + esc(s.role) + ')' : ''}</option>`).join('');
  const today = new Date().toISOString().slice(0, 10);
  $('inp-date').min = today; if (!$('inp-date').value) $('inp-date').value = today;
  loadSlots();
  $('booking-box').scrollIntoView({ behavior: 'smooth' });
}
async function loadSlots() {
  selectedSlot = null;
  if (!currentBiz || !$('inp-date').value) return;
  const staffId = currentBiz.staff.length ? $('sel-staff').value : '';
  const { slots } = await api(`/api/businesses/${currentBiz.id}/availability?date=${$('inp-date').value}&serviceId=${$('sel-service').value}&staffId=${staffId}`);
  $('slots').innerHTML = slots.length ? slots.map(t =>
    `<button type="button" class="slot" data-t="${t}">${t}</button>`).join('')
    : '<span class="empty">لا توجد أوقات متاحة في هذا اليوم</span>';
  document.querySelectorAll('.slot').forEach(el => el.onclick = () => {
    document.querySelectorAll('.slot').forEach(x => x.classList.toggle('sel', x === el));
    selectedSlot = el.dataset.t;
  });
}
['sel-service','sel-staff','inp-date'].forEach(id => $(id).addEventListener('change', loadSlots));
$('btn-book').onclick = async () => {
  $('book-msg').textContent = '';
  if (!selectedSlot) { $('book-msg').textContent = 'اختر وقتا أولا'; return; }
  try {
    const r = await api('/api/bookings', { method: 'POST', body: JSON.stringify({
      businessId: currentBiz.id, serviceId: Number($('sel-service').value),
      staffId: currentBiz.staff.length ? Number($('sel-staff').value) : null,
      date: $('inp-date').value, time: selectedSlot,
      name: $('inp-name').value, phone: $('inp-phone').value,
    })});
    $('book-msg').textContent = `✅ تم الحجز! ${$('inp-date').value} على ${selectedSlot} حتى ${r.endTime}. احتفظ برقم هاتفك لمتابعة الحجز.`;
    loadSlots();
  } catch (e) { $('book-msg').textContent = '❌ ' + e.message; }
};

// ---------- my bookings ----------
const STATUS = { pending:'في الانتظار', confirmed:'مؤكد', cancelled:'ملغي', done:'تمت الخدمة', no_show:'لم يحضر' };
$('btn-mine').onclick = async () => {
  const phone = $('mine-phone').value;
  try {
    const list = await api('/api/my-bookings?phone=' + encodeURIComponent(phone));
    $('mine-list').innerHTML = list.length ? list.map(b => `
      <div class="item"><b>${esc(b.business_name)}</b> — ${esc(b.service_name)}${b.staff_name ? ' عند ' + esc(b.staff_name) : ''}
      <br>${b.date} ${b.start_time} - ${b.end_time} <span class="badge">${STATUS[b.status]}</span>
      ${['pending','confirmed'].includes(b.status) ? `<div class="actions"><button class="chip" data-cancel="${b.id}">إلغاء الحجز</button></div>` : ''}
      </div>`).join('') : '<div class="empty">لا توجد حجوزات بهذا الرقم</div>';
    document.querySelectorAll('[data-cancel]').forEach(el => el.onclick = async () => {
      await api(`/api/my-bookings/${el.dataset.cancel}/cancel`, { method: 'POST', body: JSON.stringify({ phone }) });
      $('btn-mine').click();
    });
  } catch (e) { $('mine-list').innerHTML = '<div class="empty">❌ ' + esc(e.message) + '</div>'; }
};

// ---------- admin ----------
$('tab-login').onclick = () => { $('form-login').classList.remove('hidden'); $('form-register').classList.add('hidden'); $('tab-login').classList.add('active'); $('tab-register').classList.remove('active'); };
$('tab-register').onclick = () => { $('form-register').classList.remove('hidden'); $('form-login').classList.add('hidden'); $('tab-register').classList.add('active'); $('tab-login').classList.remove('active'); };
$('form-login').onsubmit = async e => {
  e.preventDefault();
  try {
    await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ email: $('login-email').value, password: $('login-pass').value }) });
    checkMe();
  } catch (err) { $('auth-msg').textContent = '❌ ' + err.message; }
};
$('form-register').onsubmit = async e => {
  e.preventDefault();
  try {
    await api('/api/auth/register', { method: 'POST', body: JSON.stringify({
      type: $('reg-type').value, name: $('reg-name').value, phone: $('reg-phone').value,
      address: $('reg-address').value, email: $('reg-email').value, password: $('reg-pass').value,
    })});
    loadBusinesses(); checkMe();
  } catch (err) { $('auth-msg').textContent = '❌ ' + err.message; }
};
$('btn-logout').onclick = async () => { await api('/api/auth/logout', { method: 'POST' }); checkMe(); };

let myBiz = null;
async function checkMe() {
  try {
    const { business } = await api('/api/me');
    myBiz = business;
    $('auth-box').classList.add('hidden'); $('admin-box').classList.remove('hidden');
    $('admin-title').textContent = business.name;
    fillSettings(); loadAdmin(); loadCatalog();
  } catch {
    $('auth-box').classList.remove('hidden'); $('admin-box').classList.add('hidden');
  }
}
async function loadAdmin() {
  const q = new URLSearchParams();
  if ($('filter-status').value) q.set('status', $('filter-status').value);
  if ($('filter-date').value) q.set('date', $('filter-date').value);
  const [list, stats] = await Promise.all([api('/api/admin/bookings?' + q), api('/api/admin/stats')]);
  $('stats').innerHTML = [['اليوم', stats.today || 0], ['في الانتظار', stats.pending || 0], ['تمت', stats.done || 0], ['المجموع', stats.total || 0]]
    .map(([k, v]) => `<div class="stat"><b>${v}</b>${k}</div>`).join('');
  $('admin-list').innerHTML = list.length ? list.map(b => `
    <div class="item"><b>${esc(b.customer_name)}</b> <span dir="ltr">${esc(b.customer_phone)}</span>
    <br>${esc(b.service_name)} (${b.price_dzd} دج)${b.staff_name ? ' عند ' + esc(b.staff_name) : ''}
    <br>${b.date} ${b.start_time} - ${b.end_time} <span class="badge">${STATUS[b.status]}</span>
    <div class="actions">
      ${['confirmed','done','no_show','cancelled'].map(s =>
        `<button class="chip" data-id="${b.id}" data-status="${s}">${STATUS[s]}</button>`).join('')}
    </div></div>`).join('') : '<div class="empty">لا توجد مواعيد</div>';
  document.querySelectorAll('[data-status]').forEach(el => el.onclick = async () => {
    await api('/api/admin/bookings/' + el.dataset.id, { method: 'PATCH', body: JSON.stringify({ status: el.dataset.status }) });
    loadAdmin();
  });
}
$('btn-refresh').onclick = loadAdmin;
$('filter-status').onchange = loadAdmin;
$('filter-date').onchange = loadAdmin;

async function loadCatalog() {
  const { services, staff } = await api('/api/admin/catalog');
  $('services-list').innerHTML = services.map(s => `
    <div class="item">${esc(s.name)} — ${s.price_dzd} دج (${s.duration_min} د) ${s.active ? '' : '<span class="badge">موقوفة</span>'}
    ${s.active ? `<div class="actions"><button class="chip" data-del-svc="${s.id}">إيقاف</button></div>` : ''}</div>`).join('');
  $('staff-list').innerHTML = staff.length ? staff.map(s => `
    <div class="item">${esc(s.name)} ${s.role ? '(' + esc(s.role) + ')' : ''} ${s.active ? '' : '<span class="badge">موقوف</span>'}
    ${s.active ? `<div class="actions"><button class="chip" data-del-staff="${s.id}">إيقاف</button></div>` : ''}</div>`).join('')
    : '<div class="empty">لا موظفون بعد — الحجز يتم على مستوى المحل</div>';
  document.querySelectorAll('[data-del-svc]').forEach(el => el.onclick = async () => { await api('/api/admin/services/' + el.dataset.delSvc, { method: 'DELETE' }); loadCatalog(); });
  document.querySelectorAll('[data-del-staff]').forEach(el => el.onclick = async () => { await api('/api/admin/staff/' + el.dataset.delStaff, { method: 'DELETE' }); loadCatalog(); });
}
$('form-service').onsubmit = async e => {
  e.preventDefault();
  await api('/api/admin/services', { method: 'POST', body: JSON.stringify({
    name: $('svc-name').value, price_dzd: Number($('svc-price').value), duration_min: Number($('svc-dur').value) }) });
  e.target.reset(); loadCatalog();
};
$('form-staff').onsubmit = async e => {
  e.preventDefault();
  await api('/api/admin/staff', { method: 'POST', body: JSON.stringify({ name: $('staff-name').value, role: $('staff-role').value }) });
  e.target.reset(); loadCatalog();
};
const DAYS = ['الأحد','الاثنين','الثلاثاء','الأربعاء','الخميس','الجمعة','السبت'];
function fillSettings() {
  $('set-name').value = myBiz.name; $('set-phone').value = myBiz.phone; $('set-address').value = myBiz.address || '';
  $('set-open').value = myBiz.open_time; $('set-close').value = myBiz.close_time;
  $('set-break-start').value = myBiz.break_start || ''; $('set-break-end').value = myBiz.break_end || '';
  const closed = JSON.parse(myBiz.closed_days || '[5]');
  $('closed-days').innerHTML = DAYS.map((d, i) =>
    `<label style="display:inline-block;margin:4px"><input type="checkbox" value="${i}" ${closed.includes(i) ? 'checked' : ''} style="width:auto"> ${d}</label>`).join('');
}
$('form-settings').onsubmit = async e => {
  e.preventDefault();
  try {
    await api('/api/admin/settings', { method: 'PUT', body: JSON.stringify({
      name: $('set-name').value, phone: $('set-phone').value, address: $('set-address').value,
      open_time: $('set-open').value, close_time: $('set-close').value,
      break_start: $('set-break-start').value || null, break_end: $('set-break-end').value || null,
      closed_days: [...document.querySelectorAll('#closed-days input:checked')].map(x => Number(x.value)),
    })});
    $('set-msg').textContent = '✅ تم الحفظ'; loadBusinesses();
  } catch (err) { $('set-msg').textContent = '❌ ' + err.message; }
};

loadBusinesses();
