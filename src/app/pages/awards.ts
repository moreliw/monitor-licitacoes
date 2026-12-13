import { Component, computed, effect, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AGIL_CHIP, Api, fmtDate, fmtInt, fmtMoney, MODALIDADES, type Row, UFS } from '../api';
import { Icon } from '../icon';

const STATUS: Record<string, { label: string; tone: string }> = {
  homologada: { label: 'Homologada', tone: 'b-ok' },
  parcial: { label: 'Homologação parcial', tone: 'b-info' },
  aguardando: { label: 'Sem homologação publicada', tone: 'b-warn' },
  sem_vencedor: { label: 'Sem vencedor', tone: 'b-neutral' },
  invalida: { label: 'Interrompida', tone: 'b-bad' },
};

const OUTCOMES: Record<string, string> = {
  homologado: 'Homologado', reserva: 'Cadastro de reserva', remanescente: 'Remanescente', cancelado: 'Cancelado', outro: 'Situação a conferir',
};

function day(value: string | null | undefined): string {
  return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value.split('-').reverse().join('/') : value ? fmtDate(value) : '—';
}

function difference(value: number): string {
  if (Math.abs(value) < 0.05) return 'Igual ao estimado';
  return `${Math.abs(value).toLocaleString('pt-BR', { maximumFractionDigits: 1 })}% ${value > 0 ? 'abaixo' : 'acima'} do estimado`;
}

const defaultFilters = { text: '', uf: '', year: 0, modality: 0, status: 'confirmadas', sort: 'recentes' };
interface DocumentExcerpt { document_id: number; titulo: string | null; page: number; snippet: string }

@Component({
  imports: [Icon, FormsModule, RouterLink],
  templateUrl: './awards.html',
  styleUrl: './awards.css',
})
export class AwardsPage {
  protected readonly api = inject(Api);
  private readonly route = inject(ActivatedRoute);
  private request = 0;
  protected readonly data = signal<Row | null>(null);
  protected readonly error = signal('');
  protected readonly pending = signal(false);
  protected readonly busy = signal(false);
  protected readonly status = STATUS;
  protected readonly fit = AGIL_CHIP;
  protected readonly ufs = UFS;
  protected readonly modalities = Object.entries(MODALIDADES);
  protected readonly money = fmtMoney;
  protected readonly integer = fmtInt;
  protected readonly day = day;
  protected readonly difference = difference;
  protected filters = { ...defaultFilters };
  protected page = 1;

  constructor() {
    const saved = this.route.snapshot.queryParamMap;
    this.filters = {
      text: saved.get('busca') ?? '', uf: saved.get('uf') ?? '', year: Number(saved.get('ano') ?? 0), modality: Number(saved.get('modalidade') ?? 0),
      status: saved.get('situacao') ?? 'confirmadas', sort: saved.get('ordem') ?? 'recentes',
    };
    this.page = Math.max(1, Number(saved.get('pagina')) || 1);
    void this.load();
    effect(() => {
      const progress = this.api.progress();
      if (!progress?.['running'] || String(progress['current'] ?? '').startsWith('award:')) void this.load();
    });
  }

  protected detailParams() {
    const f = this.filters;
    return { busca: f.text || null, uf: f.uf || null, ano: f.year || null, modalidade: f.modality || null,
      situacao: f.status === 'confirmadas' ? null : f.status, ordem: f.sort === 'recentes' ? null : f.sort, pagina: this.page > 1 ? this.page : null };
  }

  protected clear(): void { this.filters = { ...defaultFilters }; this.change(); }
  protected change(page = 1): void { this.page = page; void this.load(); }

  private async load(): Promise<void> {
    if (!this.api.available) return;
    const request = ++this.request;
    this.pending.set(true);
    try {
      const value = await this.api.raw.awards.list({ ...this.filters, page: this.page });
      if (request !== this.request) return;
      this.data.set(value);
      this.page = value.page;
      this.error.set('');
    } catch {
      if (request === this.request) this.error.set('Não foi possível consultar o histórico. Tente novamente.');
    } finally {
      if (request === this.request) this.pending.set(false);
    }
  }

  protected async sync(): Promise<void> {
    this.busy.set(true);
    try { await this.api.raw.awards.sync(); await this.load(); }
    catch { this.error.set('Não foi possível iniciar a busca no PNCP.'); }
    finally { this.busy.set(false); }
  }
}

@Component({
  imports: [Icon, FormsModule, RouterLink],
  templateUrl: './award-detail.html',
  styleUrl: './awards.css',
})
export class AwardDetailPage {
  protected readonly api = inject(Api);
  private readonly route = inject(ActivatedRoute);
  protected readonly id = Number(this.route.snapshot.paramMap.get('id'));
  protected readonly returnParams = this.route.snapshot.queryParams;
  protected readonly data = signal<Row | null>(null);
  protected readonly error = signal('');
  protected readonly loading = signal(true);
  protected readonly requesting = signal(false);
  protected readonly indexing = signal(false);
  protected readonly sessionNotice = signal('');
  protected readonly originRequesting = signal(false);
  protected readonly ocrPage = signal(1);
  protected readonly selectedItem = signal<number | null>(null);
  protected readonly bidPage = signal(1);
  protected readonly historyPage = signal(1);
  protected readonly messagePage = signal(1);
  protected readonly pageSize = 20;
  protected readonly filteredBids = computed(() => (this.data()?.['bids'] ?? []).filter((r: Row) => this.selectedItem() === null || r['item'] === this.selectedItem()));
  protected readonly bidItems = computed(() => [...new Set<number>((this.data()?.['bids'] ?? []).map((r: Row) => r['item']).filter(Number.isInteger))].sort((a, b) => a - b));
  protected readonly bidTypes: Record<string, string> = { proposta: 'Proposta inicial', lance: 'Lance', negociacao: 'Negociação' };
  protected readonly excerpts = signal<DocumentExcerpt[] | null>(null);
  protected readonly status = STATUS;
  protected readonly outcomes = OUTCOMES;
  protected readonly money = fmtMoney;
  protected readonly day = day;
  protected readonly difference = difference;
  protected readonly dateTime = fmtDate;
  protected readonly publishedTime = (value: string) => value ? `${day(value.slice(0, 10))} ${value.slice(11)}` : '—';
  protected readonly unitMoney = (value: number | null) => value === null ? '—' : value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL', maximumFractionDigits: 4 });
  protected search = '';
  private excerptRequest = 0;

  constructor() {
    void this.load();
    effect(() => {
      const progress = this.api.progress();
      const current = String(progress?.['current'] ?? '');
      if (!progress?.['running'] || current === `award:pncp:${this.id}` || current === `origin:pncp:${this.id}` || /^(doc|ocr):pncp:/.test(current)) void this.load();
    });
  }

  private async load(): Promise<void> {
    if (!this.api.available) { this.loading.set(false); return; }
    try {
      const value = await this.api.raw.awards.get(this.id);
      this.data.set(value);
    } catch { this.error.set('Não foi possível carregar o resultado.'); }
    finally { this.loading.set(false); }
  }

  protected async refresh(): Promise<void> {
    this.error.set('');
    this.requesting.set(true);
    try { await this.api.raw.awards.refresh(this.id); await this.load(); }
    catch { this.error.set('Não foi possível agendar a atualização.'); }
    finally { this.requesting.set(false); }
  }

  protected async indexSession(): Promise<void> {
    this.indexing.set(true);
    this.sessionNotice.set('');
    try {
      const count = await this.api.raw.awards.readSession(this.id);
      this.sessionNotice.set(count ? 'Leitura e OCR priorizados na fila de sincronização.' : 'Nenhuma ata ou página pendente de leitura.');
      await this.load();
    } catch { this.sessionNotice.set('Não foi possível agendar a leitura das atas.'); }
    finally { this.indexing.set(false); }
  }

  protected async syncOrigin(): Promise<void> {
    this.originRequesting.set(true);
    this.sessionNotice.set('');
    try {
      const queued = await this.api.raw.awards.readOrigin(this.id);
      this.sessionNotice.set(queued ? 'Consulta ao portal de origem priorizada.' : 'O portal deste processo ainda não tem coleta automática.');
      await this.load();
    } catch { this.sessionNotice.set('Não foi possível iniciar a consulta ao portal.'); }
    finally { this.originRequesting.set(false); }
  }

  protected goTo(section: string): void { document.getElementById(section)?.scrollIntoView({ block: 'start' }); }
  protected filterBids(item: number | null): void { this.selectedItem.set(item); this.bidPage.set(1); }
  protected paged(rows: Row[], page: number): Row[] { return rows.slice((page - 1) * this.pageSize, page * this.pageSize); }
  protected pages(total: number): number { return Math.ceil(total / this.pageSize); }
  protected readonly stepBack = (page: number) => page - 1;
  protected readonly stepForward = (page: number) => page + 1;

  protected async find(term = this.search): Promise<void> {
    this.search = term;
    const request = ++this.excerptRequest;
    if (term.trim().length < 3) { this.excerpts.set(null); return; }
    try {
      const hits = await this.api.raw.opps.excerpts({ id: this.id, q: term.trim().slice(0, 100) });
      if (request === this.excerptRequest) this.excerpts.set(hits);
    } catch { this.error.set('Não foi possível pesquisar os documentos.'); }
  }

  protected async open(kind: string, id = this.id, sequence?: number, documentId?: number): Promise<void> {
    this.error.set('');
    try {
      const result = await this.api.raw.open({ kind, id, sequence, documentId });
      if (!result?.ok) this.error.set('O link oficial não está disponível.');
    } catch { this.error.set('Não foi possível abrir o link oficial.'); }
  }

  protected async viewDocument(id: number, page?: number): Promise<void> {
    this.error.set('');
    try {
      const result = await this.api.raw.docs.view(page ? { id, page } : id);
      if (!result?.ok) await this.open('doc', id);
    } catch { await this.open('doc', id); }
  }
}
