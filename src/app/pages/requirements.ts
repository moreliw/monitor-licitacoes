import { Component, computed, effect, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { Api, fmtInt, SITUACAO_TEXT, UFS, type Row } from '../api';
import { Icon } from '../icon';

const categories: Record<string, string> = { nucleo: 'Fluxo legislativo', plenario: 'Plenário', complemento: 'Complemento', operacao: 'Operação', fora: 'Fora do produto' };

@Component({ imports: [FormsModule, RouterLink, Icon], templateUrl: './requirements.html', styleUrl: './requirements.css' })
export class RequirementsPage {
  protected readonly api = inject(Api);
  protected readonly data = signal<Row | null>(null);
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly search = signal('');
  protected readonly visible = computed(() => {
    const clean = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
    const term = clean(this.search());
    return (this.data()?.['demand'] ?? []).filter((d: Row) => clean(d['label']).includes(term));
  });
  protected readonly ufs = UFS;
  protected readonly statuses = SITUACAO_TEXT;
  protected readonly categories = categories;
  protected readonly number = fmtInt;
  protected readonly percent = (value: number) => `${value.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%`;
  protected readonly decimal = (value: number) => value.toLocaleString('pt-BR', { maximumFractionDigits: 1 });
  protected readonly tone = (status: string) => status === 'pronto' ? 'b-ok' : status === 'parcial' ? 'b-info' : status === 'falta' ? 'b-warn' : 'b-neutral';
  protected year = 0;
  protected uf = '';
  protected detailed = false;
  private generation = 0;

  constructor() {
    void this.load();
    effect(() => { const sync = this.api.progress(); if (sync && !sync['running']) void this.load(); });
  }

  protected async load(): Promise<void> {
    if (!this.api.available) return;
    const generation = ++this.generation;
    this.busy.set(true);
    this.error.set('');
    try {
      const result = await this.api.raw.awards.requirements({ year: this.year, uf: this.uf, detailed: this.detailed });
      if (this.generation === generation) this.data.set(result);
    } catch {
      if (this.generation === generation) this.error.set('Não foi possível calcular o levantamento.');
    } finally { if (this.generation === generation) this.busy.set(false); }
  }

  protected clear(): void { this.year = 0; this.uf = ''; this.detailed = false; this.search.set(''); void this.load(); }
}
