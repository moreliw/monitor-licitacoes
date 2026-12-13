import { normalizeText } from './classify.ts';

const software = /\b(?:softwares?|saas|sistemas?|plataformas?|ferramentas?|aplicativos?|aplicacao|solucoes?|solucao|programas? de computador)\b/;
const workflow = /\b(?:processos? legislativos?|gestao legislativa|tramitacao (?:legislativa|de proposicoes|de materias legislativas)|gerenciamento (?:de|das|dos) (?:proposicoes|materias legislativas)|sistemas? (?:de gestao )?legislativos?|sistema de apoio ao processo legislativo)\b/g;
const acquisition = /\b(?:licenc[ae]|licenciamento|locacao|manutencao|hospedagem|implantacao|implementacao|migracao|suporte|desenvolvimento|fornecimento|cessao|customizacao)\b/;
const ancillaryOnly = /^(?:[^.]{0,90}\b)?(?:radiodifusao|assessoria|consultoria|transmissao|gravacao|sonorizacao|filmagem|digitalizacao)\b/;

/** Exige um produto que execute o fluxo legislativo no próprio objeto ou na descrição de um item. */
export function legislativeWorkflowSoftware(object: string | null, item: string | null = null): boolean {
  const parent = normalizeText(object ?? '');
  const description = item === null ? parent : normalizeText(item);
  if (!description) return false;
  if (/\bsapl\b/.test(description) && acquisition.test(description) && !ancillaryOnly.test(description)) return true;
  const terms = [...description.matchAll(workflow)];
  if (!terms.length) return false;
  if (ancillaryOnly.test(description) && !/\b(?:software|saas|licenca de uso|sistema informatizado)\b/.test(description)) return false;
  return terms.some((m) => software.test(description.slice(Math.max(0, m.index - 145), m.index + m[0].length + 125)))
    || (item !== null && software.test(parent) && acquisition.test(parent));
}
