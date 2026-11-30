import { Feather } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Linking, Platform, Pressable, Switch, Text, View } from 'react-native';
import { Btn, Card, H2, Label, Notice, P, Screen } from '../src/components/ui';
import { useStore } from '../src/data/store';
import { downloadArtifact, extractArtifactUpdatedAt, getArtifactVersion, normalizeArtifactUrl } from '../src/domain/import/claudeArtifacts';
import { planImport, type ImportPlan } from '../src/domain/import/merge';
import { normText, parseSubjectText, type ParsedSubject } from '../src/domain/import/parse';
import type { Subject } from '../src/domain/types';
import { colors, fonts, radius } from '../src/theme';

type RowStatus = 'loading' | 'new' | 'updated' | 'current' | 'error' | 'external';

interface PdfSubjectRow {
  url: string;
  title: string;
  status: RowStatus;
  error?: string;
  target?: Subject;
  parsed?: ParsedSubject;
  plan?: ImportPlan;
  frameUuid?: string;
  remoteVer?: string;
  remoteUpdated?: string;
}

function titleKey(value: string): string {
  return normText(value.replace(/^\s*quiz\s+attivo\s*[·|—:-]\s*/i, ''));
}

function findSubject(subjects: Subject[], url: string, parsed?: ParsedSubject): Subject | undefined {
  const normalizedUrl = normalizeArtifactUrl(url);
  const bySource = subjects.find((subject) => {
    const current = normalizeArtifactUrl(subject.sourceUrl);
    return normalizedUrl ? current === normalizedUrl : subject.sourceUrl?.trim() === url.trim();
  });
  if (bySource) return bySource;
  const byKey = parsed?.subjectKey
    ? subjects.find((subject) => subject.subjectKey === parsed.subjectKey)
    : undefined;
  if (byKey) return byKey;
  return parsed ? subjects.find((subject) => titleKey(subject.title) === titleKey(parsed.title)) : undefined;
}

export default function PdfSubjects() {
  const router = useRouter();
  const { data, applyImportPlan, updateSubjectArtifact, checkSubjectUpdates } = useStore();
  const pdfLinks = data.settings.pdfSubjectIndex?.link ?? [];
  const links = useMemo(() => {
    const result = [...pdfLinks];
    const seen = new Set(result.map(({ url }) => normalizeArtifactUrl(url) ?? url));
    for (const subject of data.subjects) {
      const url = normalizeArtifactUrl(subject.sourceUrl);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      result.push({ url, ordine: result.length + 1 });
    }
    return result.sort((a, b) => a.ordine - b.ordine);
  }, [pdfLinks, data.subjects]);
  const [rows, setRows] = useState<PdfSubjectRow[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [approveModified, setApproveModified] = useState(false);
  const [summary, setSummary] = useState<string[]>([]);

  const loadRows = useCallback(async () => {
    if (!links.length) {
      setRows([]);
      return;
    }
    if (Platform.OS === 'web') {
      setRows(
        links.map(({ url }) => {
          const target = findSubject(data.subjects, url);
          return {
            url,
            title: target?.title ?? 'Materia non ancora importata',
            status: 'external' as const,
            target,
          };
        }),
      );
      return;
    }

    setLoading(true);
    setSummary([]);
    setRows(links.map(({ url }) => ({ url, title: 'Lettura del link…', status: 'loading' })));
    const loaded: PdfSubjectRow[] = [];
    for (const { url } of links) {
      try {
        const target = findSubject(data.subjects, url);
        const version = await getArtifactVersion(url, target?.artifactFrameUuid, 25_000);
        const html = await downloadArtifact(version.uuid, version.ver, url, 25_000);
        const parsed = parseSubjectText(html, target?.title ?? url.split('/').pop() ?? 'materia', 'auto');
        parsed.sourceUrl = normalizeArtifactUrl(url) ?? url;
        const matched = findSubject(data.subjects, url, parsed);
        const plan = planImport(matched, parsed);
        const hasChanges = plan.added.length > 0 || plan.modified.length > 0 || plan.lessonCompleted > 0;
        loaded.push({
          url,
          title: parsed.title,
          status: !matched ? 'new' : hasChanges ? 'updated' : 'current',
          target: matched,
          parsed,
          plan,
          frameUuid: version.uuid,
          remoteVer: version.ver,
          remoteUpdated: extractArtifactUpdatedAt(html),
        });
      } catch (error) {
        loaded.push({
          url,
          title: findSubject(data.subjects, url)?.title ?? 'Materia non identificata',
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        });
      }
      setRows([...loaded, ...links.slice(loaded.length).map(({ url: pendingUrl }) => ({
        url: pendingUrl,
        title: 'In attesa…',
        status: 'loading' as const,
      }))]);
    }
    setRows(loaded);
    setLoading(false);
  }, [links, data.subjects]);

  useEffect(() => {
    void loadRows();
  }, [loadRows]);

  const selectableNew = useMemo(() => rows.filter((row) => row.status === 'new'), [rows]);
  const selectableUpdated = useMemo(() => rows.filter((row) => row.status === 'updated'), [rows]);
  const selectedRows = useMemo(
    () => rows.filter((row) => selected.has(row.url) && row.parsed && row.plan),
    [rows, selected],
  );
  const hasSelectedChanges = selectedRows.some((row) => row.plan?.modified.length);

  const toggleSelected = (url: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(url)) next.delete(url);
      else next.add(url);
      return next;
    });
  };

  const selectGroup = (items: PdfSubjectRow[]) => {
    setSelected((current) => {
      const next = new Set(current);
      items.forEach((row) => next.add(row.url));
      return next;
    });
  };

  const importSelected = () => {
    const results: string[] = [];
    for (const row of selectedRows) {
      if (!row.parsed || !row.plan) continue;
      const id = applyImportPlan({
        target: row.target,
        parsed: row.parsed,
        plan: row.plan,
        approveModified,
        sourceUrl: normalizeArtifactUrl(row.url) ?? row.url,
      });
      updateSubjectArtifact(id, {
        artifactFrameUuid: row.frameUuid,
        artifactRemoteVer: row.remoteVer,
        artifactRemoteUpdated: row.remoteUpdated,
        artifactLastCheck: Date.now(),
      });
      results.push(
        `${row.title}: ${row.plan.added.length} nuove, ${approveModified ? row.plan.modified.length : 0} sostituite, ${approveModified ? 0 : row.plan.modified.length} lasciate invariate senza consenso, ${row.plan.lessonCompleted} lezioni completate`,
      );
    }
    if (results.length) {
      setSummary(results);
      setSelected(new Set());
      void checkSubjectUpdates(true);
    }
  };

  const openQuiz = async (url: string) => {
    try {
      await Linking.openURL(url);
    } catch {
      setSummary([`Non riesco ad aprire il link: ${url}`]);
    }
  };

  return (
    <Screen title="Materie dal PDF" onBack={() => router.back()}>
      <Card tone="ink">
        <H2 color={colors.secondaryForeground}>Elenco dei quiz</H2>
        <P color={colors.inkSoft} style={{ fontSize: 14 }}>
          I link vengono controllati uno alla volta. Le nuove domande o le modifiche entrano nell’app solo dopo una tua
          conferma.
        </P>
        {data.settings.pdfSubjectIndex?.dataPdf ? (
          <P color={colors.inkSoft} style={{ fontSize: 13 }}>
            Elenco del {String(data.settings.pdfSubjectIndex.dataPdf).replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$3/$2/$1')} · {links.length} link
          </P>
        ) : null}
      </Card>
      {Platform.OS === 'web' ? (
        <Notice>
          Nel browser puoi aprire il quiz originale o importare un file JSON/HTML dalla schermata Materie. Il controllo
          automatico dei link è disponibile su Android.
        </Notice>
      ) : (
        <>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            <Btn
              title="Seleziona tutte le nuove"
              small
              variant="ghost"
              disabled={loading || selectableNew.length === 0}
              onPress={() => selectGroup(selectableNew)}
            />
            <Btn
              title="Seleziona tutti gli aggiornamenti"
              small
              variant="ghost"
              disabled={loading || selectableUpdated.length === 0}
              onPress={() => selectGroup(selectableUpdated)}
            />
            <Btn
              title="Controlla elenco"
              small
              variant="ghost"
              icon="refresh-cw"
              loading={loading}
              disabled={loading || links.length === 0}
              onPress={() => void loadRows()}
            />
          </View>
          {hasSelectedChanges ? (
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 10,
                paddingHorizontal: 4,
              }}
            >
              <P style={{ flex: 1, fontSize: 14 }}>
                Autorizzo la sostituzione delle domande modificate selezionate
              </P>
              <Switch
                value={approveModified}
                onValueChange={setApproveModified}
                trackColor={{ false: colors.input, true: colors.accent }}
                thumbColor={approveModified ? colors.primary : colors.card}
              />
            </View>
          ) : null}
          <Btn
            title={`Importa/Aggiorna selezionate (${selectedRows.length})`}
            icon="check"
            disabled={loading || selectedRows.length === 0}
            onPress={importSelected}
          />
        </>
      )}
      {summary.length ? (
        <Card>
          <H2>Riepilogo</H2>
          {summary.map((line, index) => (
            <P key={`${index}-${line}`} style={{ fontSize: 13.5, lineHeight: 19 }}>
              {line}
            </P>
          ))}
        </Card>
      ) : null}
      {!links.length ? (
        <Notice>Non hai ancora caricato un elenco PDF. Puoi farlo dalla schermata Materie.</Notice>
      ) : null}
      {rows.map((row, index) => (
        <Card key={row.url} tone={row.status === 'updated' ? 'accent' : 'plain'}>
          <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 12 }}>
            {row.status === 'loading' ? (
              <ActivityIndicator color={colors.accent} />
            ) : row.status === 'new' || row.status === 'updated' ? (
              <Pressable
                onPress={() => toggleSelected(row.url)}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: selected.has(row.url) }}
                accessibilityLabel={`Seleziona ${row.title}`}
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: 8,
                  alignItems: 'center',
                  justifyContent: 'center',
                  backgroundColor: selected.has(row.url) ? colors.accent : colors.card,
                  borderWidth: 1,
                  borderColor: colors.input,
                }}
              >
                <Feather name={selected.has(row.url) ? 'check-square' : 'square'} size={18} color={selected.has(row.url) ? colors.primary : colors.mutedForeground} />
              </Pressable>
            ) : null}
            <View style={{ flex: 1, minWidth: 0, gap: 6 }}>
              <H2>{index + 1}. {row.title}</H2>
              <Label>
                {row.status === 'loading' ? 'Controllo…' : row.status === 'new' ? 'Nuova materia' : row.status === 'updated' ? 'Aggiornamento disponibile' : row.status === 'current' ? 'Nessuna differenza' : row.status === 'error' ? 'Controllo non riuscito' : row.target ? 'Già presente' : 'Apri o importa il file'}
              </Label>
              {row.plan ? (
                <P color={colors.mutedForeground} style={{ fontSize: 13 }}>
                  {row.plan.added.length} nuove · {row.plan.modified.length} modificate
                  {row.plan.missing > 0 ? ` · ${row.plan.missing} assenti online, restano nell’app` : ''}
                </P>
              ) : null}
              {row.plan && row.plan.lessonCompleted > 0 ? (
                <P color={colors.success} style={{ fontSize: 13 }}>
                  Lezioni completate: {row.plan.lessonCompleted} domande
                </P>
              ) : null}
              {row.parsed ? (
                <P color={colors.mutedForeground} style={{ fontSize: 13 }}>
                  {row.parsed.questions.filter((question) => !(question.lz > 0) && !question.lessonIds?.length).length} domande senza lezione, non selezionabili per capitolo.
                </P>
              ) : null}
              {row.plan?.modified.length ? (
                <View style={{ backgroundColor: colors.card, borderRadius: radius.base, padding: 10, gap: 4 }}>
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: colors.destructive }}>ATTUALE</Text>
                  <P style={{ fontSize: 13 }} numberOfLines={2}>{row.plan.modified[0].old.q}</P>
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: colors.success }}>NUOVA</Text>
                  <P style={{ fontSize: 13 }} numberOfLines={2}>{row.plan.modified[0].next.q}</P>
                  {row.plan.modified.length > 1 ? (
                    <P color={colors.mutedForeground} style={{ fontSize: 12 }}>
                      Altre {row.plan.modified.length - 1} modifiche
                    </P>
                  ) : null}
                </View>
              ) : null}
              {row.error ? <Notice tone="danger">{row.error}</Notice> : null}
              <Text numberOfLines={2} style={{ fontFamily: fonts.body, fontSize: 11.5, color: colors.mutedForeground }}>
                {row.url}
              </Text>
              <Btn title="Apri il quiz" small variant="ghost" icon="external-link" onPress={() => void openQuiz(row.url)} />
            </View>
          </View>
        </Card>
      ))}
      {loading ? (
        <P color={colors.mutedForeground} style={{ fontSize: 13, textAlign: 'center' }}>
          Attendere: il controllo procede in ordine, con un massimo di 25 secondi per ogni richiesta.
        </P>
      ) : null}
      <Btn title="Torna alle materie" variant="ghost" onPress={() => router.push('/subjects')} />
    </Screen>
  );
}
