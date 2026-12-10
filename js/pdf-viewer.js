/* ==============================================
   VISOR PDF EMERGENTE - MATUASD
   Abre un PDF en una ventana modal, dibujado página a página con PDF.js
   (js/vendor/pdfjs/, build "legacy" para navegadores antiguos).

   Uso: cualquier elemento con data-pdf abre el visor.
     <button data-pdf="../resources/x.pdf"
             data-pdf-title="Título"
             data-pdf-print="true">Ver</button>

   data-pdf-print="true"  → muestra Imprimir y Descargar.
   sin data-pdf-print     → solo lectura: sin botones, Ctrl+P / Ctrl+S
                            bloqueados y la impresión del navegador sale
                            en blanco mientras el visor está abierto.
   Es una barrera disuasoria, no un candado: quien lee la página puede
   capturar la pantalla. Por eso el PDF de solo lectura además va cifrado
   sin permiso de impresión (respetado por Chrome, Edge y Acrobat).
   ============================================== */

import * as pdfjsLib from './vendor/pdfjs/pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc =
  new URL('./vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;

const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3];
const MAX_FIT_SCALE = 1.6;   // en pantallas anchas no estirar la hoja de más
const PRINT_SCALE = 2;       // ≈144 ppp al imprimir

class PdfViewer {
  constructor() {
    this.docs = new Map();        // url → promesa del documento (caché)
    this.doc = null;
    this.printable = false;
    this.zoomIndex = ZOOM_STEPS.indexOf(1);
    this.baseSize = null;         // tamaño de la página 1 a escala 1
    this.pages = [];              // { el, canvas, task, scale }
    this.current = 1;
    this.lastFocus = null;
    this.loadToken = 0;

    this.build();
    this.bindTriggers();
  }

  /* ---------- DOM ---------- */

  build() {
    const root = document.createElement('div');
    root.className = 'pdf-viewer';
    root.hidden = true;
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.setAttribute('aria-labelledby', 'pdf-viewer-title');
    root.innerHTML = `
      <div class="pdf-viewer__backdrop" data-pdf-close></div>
      <div class="pdf-viewer__window">
        <header class="pdf-viewer__bar">
          <h2 class="pdf-viewer__title" id="pdf-viewer-title"></h2>
          <div class="pdf-viewer__controls">
            <label class="pdf-viewer__pager">
              <span class="visually-hidden">Página</span>
              <input class="pdf-viewer__page-input" type="number" min="1" value="1" inputmode="numeric">
              <span class="pdf-viewer__page-total">/ –</span>
            </label>
            <div class="pdf-viewer__zoom">
              <button type="button" class="pdf-viewer__btn" data-zoom="-1" aria-label="Reducir">−</button>
              <span class="pdf-viewer__zoom-value">100%</span>
              <button type="button" class="pdf-viewer__btn" data-zoom="1" aria-label="Ampliar">+</button>
            </div>
            <button type="button" class="pdf-viewer__btn pdf-viewer__btn--text" data-pdf-print-btn>🖨️ Imprimir</button>
            <a class="pdf-viewer__btn pdf-viewer__btn--text" data-pdf-download download>⬇️ Descargar</a>
          </div>
          <button type="button" class="pdf-viewer__close" data-pdf-close aria-label="Cerrar">×</button>
        </header>
        <p class="pdf-viewer__notice">🔒 Documento de solo lectura: disponible para consulta en línea, sin impresión ni descarga.</p>
        <div class="pdf-viewer__scroll">
          <div class="pdf-viewer__pages"></div>
          <p class="pdf-viewer__status" role="status"></p>
        </div>
      </div>`;
    document.body.appendChild(root);

    const printArea = document.createElement('div');
    printArea.className = 'pdf-print-area';
    printArea.setAttribute('aria-hidden', 'true');
    document.body.appendChild(printArea);

    this.root = root;
    this.printArea = printArea;
    this.titleEl = root.querySelector('.pdf-viewer__title');
    this.scroller = root.querySelector('.pdf-viewer__scroll');
    this.pagesEl = root.querySelector('.pdf-viewer__pages');
    this.statusEl = root.querySelector('.pdf-viewer__status');
    this.pageInput = root.querySelector('.pdf-viewer__page-input');
    this.pageTotal = root.querySelector('.pdf-viewer__page-total');
    this.zoomValue = root.querySelector('.pdf-viewer__zoom-value');
    this.printBtn = root.querySelector('[data-pdf-print-btn]');
    this.downloadLink = root.querySelector('[data-pdf-download]');

    root.querySelectorAll('[data-pdf-close]').forEach(el =>
      el.addEventListener('click', () => this.close()));
    root.querySelectorAll('[data-zoom]').forEach(btn =>
      btn.addEventListener('click', () => this.zoom(Number(btn.dataset.zoom))));
    this.printBtn.addEventListener('click', () => this.print());
    this.pageInput.addEventListener('change', () => this.goTo(Number(this.pageInput.value)));

    this.scroller.addEventListener('scroll', () => {
      if (this.scrollFrame) return;
      this.scrollFrame = requestAnimationFrame(() => {
        this.scrollFrame = null;
        this.updateCurrentPage();
      });
    }, { passive: true });

    // Sin menú contextual sobre las páginas ("Guardar imagen como…").
    this.pagesEl.addEventListener('contextmenu', e => {
      if (!this.printable) e.preventDefault();
    });

    document.addEventListener('keydown', e => this.onKeydown(e), true);
    window.addEventListener('resize', () => {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = setTimeout(() => this.isOpen() && this.layout(), 200);
    });

    this.observer = new IntersectionObserver(entries => {
      entries.forEach(entry => {
        const n = Number(entry.target.dataset.page);
        if (entry.isIntersecting) this.renderPage(n);
        else this.releasePage(n);
      });
    }, { root: this.scroller, rootMargin: '150% 0px' });
  }

  bindTriggers() {
    document.addEventListener('click', e => {
      const trigger = e.target.closest('[data-pdf]');
      if (!trigger) return;
      e.preventDefault();
      this.open({
        url: trigger.dataset.pdf,
        title: trigger.dataset.pdfTitle || trigger.textContent.trim(),
        printable: trigger.dataset.pdfPrint === 'true',
        trigger
      });
    });
  }

  isOpen() {
    return !this.root.hidden;
  }

  /* ---------- Abrir / cerrar ---------- */

  async open({ url, title, printable, trigger }) {
    const token = ++this.loadToken;
    this.lastFocus = trigger || document.activeElement;
    this.printable = printable;
    this.zoomIndex = ZOOM_STEPS.indexOf(1);   // cada documento abre ajustado al ancho
    this.titleEl.textContent = title;
    this.root.classList.toggle('pdf-viewer--protected', !printable);
    this.printBtn.hidden = !printable;
    this.downloadLink.hidden = !printable;
    if (printable) this.downloadLink.href = url; else this.downloadLink.removeAttribute('href');

    document.documentElement.classList.add('pdf-viewer-open');
    document.documentElement.classList.toggle('pdf-protected', !printable);
    this.root.hidden = false;
    this.root.querySelector('.pdf-viewer__close').focus();

    this.clearPages();
    this.setStatus('Cargando documento…');

    try {
      if (!this.docs.has(url)) {
        const task = pdfjsLib.getDocument({ url });
        this.docs.set(url, task.promise);
      }
      const doc = await this.docs.get(url);
      if (token !== this.loadToken) return;   // se abrió otro mientras cargaba
      this.doc = doc;
      const first = await doc.getPage(1);
      if (token !== this.loadToken) return;
      const vp = first.getViewport({ scale: 1 });
      this.baseSize = { width: vp.width, height: vp.height };
      this.pageInput.max = doc.numPages;
      this.pageTotal.textContent = `/ ${doc.numPages}`;
      this.setStatus('');
      this.createPages();
      this.layout();
    } catch (err) {
      this.docs.delete(url);
      console.error('[PdfViewer]', err);
      this.setStatus('No se pudo cargar el documento. Revisa tu conexión e inténtalo de nuevo.');
    }
  }

  close() {
    if (!this.isOpen()) return;
    this.loadToken++;
    if (!this.printing) this.clearPrint();
    this.clearPages();
    this.doc = null;
    this.root.hidden = true;
    document.documentElement.classList.remove('pdf-viewer-open', 'pdf-protected');
    if (this.lastFocus && this.lastFocus.focus) this.lastFocus.focus();
  }

  /* ---------- Páginas ---------- */

  createPages() {
    const frag = document.createDocumentFragment();
    for (let n = 1; n <= this.doc.numPages; n++) {
      const el = document.createElement('div');
      el.className = 'pdf-viewer__page';
      el.dataset.page = n;
      el.setAttribute('aria-label', `Página ${n}`);
      frag.appendChild(el);
      this.pages[n] = { el, canvas: null, task: null, scale: 0, size: null };
    }
    this.pagesEl.appendChild(frag);
  }

  clearPages() {
    this.observer.disconnect();
    this.pages.forEach((p, n) => p && this.releasePage(n));
    this.pages = [];
    this.pagesEl.innerHTML = '';
    this.current = 1;
    this.pageInput.value = 1;
    this.pageTotal.textContent = '/ –';
  }

  // Escala real = ajuste al ancho disponible × zoom elegido.
  scale() {
    const available = this.scroller.clientWidth - 32;
    const fit = Math.min(available / this.baseSize.width, MAX_FIT_SCALE);
    return fit * ZOOM_STEPS[this.zoomIndex];
  }

  layout() {
    if (!this.doc) return;
    const keep = this.current;
    const s = this.scale();
    this.pages.forEach(p => {
      if (!p) return;
      const size = p.size || this.baseSize;
      p.el.style.width = `${Math.floor(size.width * s)}px`;
      p.el.style.height = `${Math.floor(size.height * s)}px`;
    });
    this.zoomValue.textContent = `${Math.round(ZOOM_STEPS[this.zoomIndex] * 100)}%`;
    this.goTo(keep, false);
    // Volver a observar fuerza a re-evaluar qué páginas están a la vista.
    this.observer.disconnect();
    this.pages.forEach(p => p && this.observer.observe(p.el));
  }

  async renderPage(n) {
    const p = this.pages[n];
    if (!p || !this.doc) return;
    const s = this.scale();
    if (p.canvas && p.scale === s) return;
    this.releasePage(n);

    const doc = this.doc;
    const page = await doc.getPage(n);
    if (doc !== this.doc || this.pages[n] !== p) return;

    const viewport = page.getViewport({ scale: s });
    if (!p.size) {
      const base = page.getViewport({ scale: 1 });
      p.size = { width: base.width, height: base.height };
      p.el.style.width = `${Math.floor(viewport.width)}px`;
      p.el.style.height = `${Math.floor(viewport.height)}px`;
    }

    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width * ratio);
    canvas.height = Math.floor(viewport.height * ratio);
    canvas.style.width = `${Math.floor(viewport.width)}px`;
    canvas.style.height = `${Math.floor(viewport.height)}px`;
    canvas.setAttribute('draggable', 'false');

    p.canvas = canvas;
    p.scale = s;
    p.task = page.render({
      canvas,
      viewport,
      transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : null
    });
    p.el.appendChild(canvas);

    try {
      await p.task.promise;
    } catch (err) {
      if (err && err.name !== 'RenderingCancelledException') console.error('[PdfViewer]', err);
    } finally {
      if (p.canvas === canvas) p.task = null;
    }
  }

  // Libera el lienzo de una página lejana: con 130 páginas en un móvil la
  // memoria se agota si se conservan todas.
  releasePage(n) {
    const p = this.pages[n];
    if (!p) return;
    if (p.task) { p.task.cancel(); p.task = null; }
    if (p.canvas) {
      p.canvas.width = 0;
      p.canvas.height = 0;
      p.canvas.remove();
      p.canvas = null;
    }
    p.scale = 0;
  }

  updateCurrentPage() {
    if (!this.doc) return;
    const middle = this.scroller.scrollTop + this.scroller.clientHeight / 2;
    let n = 1;
    for (let i = 1; i < this.pages.length; i++) {
      if (this.pages[i].el.offsetTop <= middle) n = i; else break;
    }
    this.current = n;
    if (document.activeElement !== this.pageInput) this.pageInput.value = n;
  }

  goTo(n, smooth = true) {
    if (!this.doc) return;
    n = Math.max(1, Math.min(this.doc.numPages, Math.round(n) || 1));
    const target = this.pages[n].el.offsetTop - 16;
    this.scroller.scrollTo({ top: n === 1 ? 0 : target, behavior: smooth ? 'smooth' : 'auto' });
    this.current = n;
    this.pageInput.value = n;
  }

  zoom(step) {
    const next = Math.max(0, Math.min(ZOOM_STEPS.length - 1, this.zoomIndex + step));
    if (next === this.zoomIndex) return;
    this.zoomIndex = next;
    this.layout();
  }

  setStatus(text) {
    this.statusEl.textContent = text;
    this.statusEl.hidden = !text;
  }

  /* ---------- Teclado ---------- */

  onKeydown(e) {
    if (!this.isOpen()) return;
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();

    if (!this.printable && mod && (key === 'p' || key === 's')) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (this.printable && mod && key === 'p') {
      e.preventDefault();
      this.print();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      this.close();
      return;
    }
    if (e.key === 'Tab') this.trapFocus(e);
  }

  trapFocus(e) {
    const focusable = Array.from(this.root.querySelectorAll(
      'button:not([hidden]), a[href]:not([hidden]), input'
    )).filter(el => el.offsetParent !== null);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }

  /* ---------- Impresión (solo documentos imprimibles) ---------- */

  // Dibuja todas las páginas como imágenes en .pdf-print-area y lanza el
  // diálogo del navegador; el CSS de impresión oculta el resto del sitio.
  // Funciona igual en Chrome, Firefox y Safari, sin depender del visor PDF
  // nativo (que en el móvil no se puede incrustar).
  async print() {
    if (!this.printable || !this.doc || this.printing) return;
    this.printing = true;
    const label = this.printBtn.textContent;
    this.printBtn.textContent = '⏳ Preparando…';
    this.printBtn.disabled = true;

    this.clearPrint();
    const urls = this.printUrls;
    try {
      const doc = this.doc;
      let landscape = false;
      for (let n = 1; n <= doc.numPages; n++) {
        const page = await doc.getPage(n);
        const viewport = page.getViewport({ scale: PRINT_SCALE });
        if (n === 1) landscape = viewport.width > viewport.height;
        const canvas = document.createElement('canvas');
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        await page.render({ canvas, viewport, intent: 'print' }).promise;
        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
        urls.push(URL.createObjectURL(blob));
        canvas.width = canvas.height = 0;
      }

      this.printArea.innerHTML =
        `<style>@page { size: ${landscape ? 'landscape' : 'portrait'}; margin: 0; }</style>` +
        urls.map(u => `<img class="pdf-print-area__page" src="${u}" alt="">`).join('');
      await Promise.all(Array.from(this.printArea.querySelectorAll('img'))
        .map(img => img.decode().catch(() => {})));

      document.documentElement.classList.add('pdf-printing');
      // En el móvil window.print() no espera al diálogo: se limpia en
      // afterprint (o al cerrar el visor / volver a imprimir), no aquí.
      window.addEventListener('afterprint', () => this.clearPrint(), { once: true });
      window.print();
    } catch (err) {
      console.error('[PdfViewer]', err);
      this.clearPrint();
      // Último recurso: el visor nativo del navegador en otra pestaña.
      window.open(this.downloadLink.href, '_blank', 'noopener');
    } finally {
      this.printBtn.textContent = label;
      this.printBtn.disabled = false;
      this.printing = false;
    }
  }

  clearPrint() {
    document.documentElement.classList.remove('pdf-printing');
    this.printArea.innerHTML = '';
    (this.printUrls || []).forEach(u => URL.revokeObjectURL(u));
    this.printUrls = [];
  }
}

window.pdfViewer = new PdfViewer();
