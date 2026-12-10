import { Feather } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Text,
  View,
} from 'react-native';
import { Btn, Card, H2, Label, Notice, P, Screen } from '../src/components/ui';
import { useStore } from '../src/data/store';
import { contentKey } from '../src/domain/import/merge';
import {
  clearRemoteCacheForUrls,
  evaluate,
  fetchRemoteBatch,
  matchSubject,
  type RemoteRequest,
  type RemoteSubject,
} from '../src/domain/import/subjectUpdates';
import { normalizeArtifactUrl } from '../src/domain/import/claudeArtifacts';
import type { AppData, Question, Subject } from '../src/domain/types';
import { colors, fonts, radius } from '../src/theme';

type RowStatus = 'loading' | 'new' | 'updated' | 'current' | 'error' | 'external';

interface RemoteRow extends RemoteSubject {
  loading?: boolean;
  external?: boolean;
}

interface PdfSubjectRow {
  url: string;
  title: string;
  status: RowStatus;
  remote: RemoteRow;
  target?: Subject;
  evaluation: ReturnType<typeof evaluate>;
}

function collectRequests(data: AppData): RemoteRequest[] {
  const requests = new Map<string, RemoteRequest>();
  for (const item of data.settings.pdfSubjectIndex?.link ?? []) {
    const url = normalizeArtifactUrl(item.url);
    if (url && !requests.has(url)) requests.set(url, { url });
  }
  for (const subject of data.subjects) {
    const url = normalizeArtifactUrl(subject.sourceUrl);
    if (!url) continue;
    const existing = requests.get(url);
    // Niente knownVer: questa schermata deve sempre poter mostrare il contenuto e le novità ancora da decidere,
    // anche dopo un riavvio dell'app (cache vuota) o quando la versione online è già stata registrata.
    requests.set(url, {
      url,
      knownUuid: subject.artifactFrameUuid ?? existing?.knownUuid,
    });
  }
  return [...requests.values()];
}

function QuestionVersion({ label, color, question }: { label: string; color: string; question: Question }) {
  return (
    <View style={{ gap: 5 }}>
      <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color }}>{label}</Text>
      <P style={{ fontSize: 13.5, lineHeight: 19 }}>{question.q}</P>
      <View style={{ gap: 3, paddingLeft: 6 }}>
        {question.opts.map((option, index) => {
          const correct = index === question.ci;
          return (
            <Text
              key={`${question.id}-${index}`}
              style={{
                fontFamily: correct ? fonts.bodyBold : fonts.body,
                fontSize: 12.5,
                lineHeight: 18,
                color: correct ? colors.success : colors.mutedForeground,
              }}
            >
              {correct ? '✓ ' : '• '}{option}
            </Text>
          );
        })}
      </View>
      <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: colors.success }}>
        Risposta corretta: {question.opts[question.ci] ?? 'non indicata'}
      </Text>
    </View>
  );
}

export default function PdfSubjects() {
  const router = useRouter();
  const { data, applyImportPlan, updateSubjectArtifact, updateSettings, checkSubjectUpdates } = useStore();
  const dataRef = useRef(data);
  dataRef.current = data;
  const [remoteRows, setRemoteRows] = useState<RemoteRow[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [accepted, setAccepted] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState<{ completed: number; total: number } | null>(null);
  const [summary, setSummary] = useState<string[]>([]);
  const [diffUrl, setDiffUrl] = useState<string | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const runIdRef = useRef(0);

  const pdfSignature = JSON.stringify([
    data.settings.pdfSubjectIndex?.dataPdf ?? null,
    data.settings.pdfSubjectIndex?.caricatoIl ?? null,
    data.settings.pdfSubjectIndex?.link ?? [],
  ]);
  const pdfSignatureRef = useRef(pdfSignature);
  const requestCount = useMemo(() => collectRequests(data).length, [data]);

  const loadRows = useCallback(async (force = false, onlyUrl?: string) => {
    const requests = collectRequests(dataRef.current);
    const requested = onlyUrl ? requests.filter((request) => request.url === onlyUrl) : requests;
    if (!requested.length) {
      if (!onlyUrl) setRemoteRows([]);
      setLoading(false);
      setProgress(null);
      return;
    }

    const runId = ++runIdRef.current;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setLoading(true);
    setSummary([]);
    setProgress({ completed: 0, total: requested.length });
    if (force) clearRemoteCacheForUrls(requested.map((request) => request.url));

    if (Platform.OS === 'web') {
      const externalRows = requested.map((request) => ({ url: request.url, external: true }));
      if (onlyUrl) {
        setRemoteRows((current) => replaceRow(current, onlyUrl, externalRows[0]));
      } else {
        setRemoteRows(externalRows);
      }
      setLoading(false);
      setProgress(null);
      return;
    }

    if (onlyUrl) {
      setRemoteRows((current) => replaceRow(current, onlyUrl, { url: onlyUrl, loading: true }));
    } else {
      setRemoteRows(requested.map((request) => ({ url: request.url, loading: true })));
    }

    const results = await fetchRemoteBatch(requested, {
      signal: controller.signal,
      onProgress: (completed, total) => {
        if (runIdRef.current === runId) setProgress({ completed, total });
      },
    });
    if (controller.signal.aborted || runIdRef.current !== runId) return;
    if (onlyUrl) {
      const refreshed = results[0] ?? { url: onlyUrl, error: 'Non è stato possibile controllare il link.' };
      setRemoteRows((current) => replaceRow(current, onlyUrl, refreshed));
    } else {
      setRemoteRows(results);
    }
    setLoading(false);
    setProgress(null);
    setSelected(new Set());
    setAccepted(new Set());
  }, []);

  useEffect(() => {
    void loadRows();
    return () => {
      runIdRef.current += 1;
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, [loadRows]);

  useEffect(() => {
    if (pdfSignatureRef.current === pdfSignature) return;
    pdfSignatureRef.current = pdfSignature;
    void loadRows();
  }, [pdfSignature, loadRows]);

  const rows = useMemo<PdfSubjectRow[]>(
    () =>
      remoteRows.map((remote) => {
        const evaluation = evaluate(remote, data.subjects, data.settings.ignoredModifications ?? {});
        const target = evaluation.target ?? matchSubject(data.subjects, remote.url, remote.parsed);
        const status: RowStatus = remote.loading
          ? 'loading'
          : remote.external
            ? 'external'
            : evaluation.status;
        return {
          url: remote.url,
          title: remote.parsed?.title ?? target?.title ?? (remote.external ? 'Materia non ancora importata' : 'Materia non identificata'),
          status,
          remote,
          target,
          evaluation,
        };
      }),
    [remoteRows, data.subjects, data.settings.ignoredModifications],
  );

  const selectableNew = useMemo(() => rows.filter((row) => row.status === 'new'), [rows]);
  const selectableUpdated = useMemo(() => rows.filter((row) => row.status === 'updated'), [rows]);
  const selectedRows = useMemo(
    () => rows.filter((row) => selected.has(row.url) && row.remote.parsed && row.evaluation.plan),
    [rows, selected],
  );
  const diffRow = rows.find((row) => row.url === diffUrl);
  const diffPairs = diffRow?.evaluation.plan?.modified ?? [];

  const toggleSelected = (url: string) => {
    const wasSelected = selected.has(url);
    setSelected((current) => {
      const next = new Set(current);
      if (wasSelected) next.delete(url);
      else next.add(url);
      return next;
    });
    if (wasSelected) {
      setAccepted((current) => {
        const next = new Set(current);
        next.delete(url);
        return next;
      });
    }
  };

  const selectGroup = (items: PdfSubjectRow[]) => {
    setSelected((current) => {
      const next = new Set(current);
      items.forEach((row) => next.add(row.url));
      return next;
    });
  };

  const acceptModifications = (row: PdfSubjectRow) => {
    setAccepted((current) => new Set(current).add(row.url));
    setSelected((current) => new Set(current).add(row.url));
  };

  const ignoreModifications = (row: PdfSubjectRow) => {
    if (!row.target || !row.evaluation.plan) return;
    const current = data.settings.ignoredModifications ?? {};
    const keys = row.evaluation.plan.modified.map(({ next }) => contentKey(next));
    updateSettings({
      ignoredModifications: {
        ...current,
        [row.target.id]: [...new Set([...(current[row.target.id] ?? []), ...keys])],
      },
    });
    setSelected((items) => {
      const next = new Set(items);
      next.delete(row.url);
      return next;
    });
    setAccepted((items) => {
      const next = new Set(items);
      next.delete(row.url);
      return next;
    });
    void checkSubjectUpdates(true, true);
  };

  const restoreIgnored = (subjectId: string) => {
    const next = { ...(data.settings.ignoredModifications ?? {}) };
    delete next[subjectId];
    updateSettings({ ignoredModifications: next });
    void checkSubjectUpdates(true, true);
  };

  const importSelected = () => {
    const results: string[] = [];
    setSummary([]);
    for (const row of selectedRows) {
      const parsed = row.remote.parsed;
      const plan = row.evaluation.plan;
      if (!parsed || !plan) continue;
      const acceptedForRow = accepted.has(row.url);
      const id = applyImportPlan({
        target: row.target,
        parsed,
        plan,
        approveModified: acceptedForRow,
        sourceUrl: normalizeArtifactUrl(row.url) ?? row.url,
      });
      updateSubjectArtifact(id, {
        artifactFrameUuid: row.remote.uuid,
        artifactRemoteVer: row.remote.ver,
        artifactRemoteUpdated: row.remote.updatedAt,
        artifactLastCheck: Date.now(),
      });
      results.push(
        `${row.title}: ${plan.added.length} nuove, ${acceptedForRow ? plan.modified.length : 0} modifiche applicate, ${acceptedForRow ? 0 : plan.modified.length} ancora da decidere, ${plan.lessonCompleted} lezioni completate.`,
      );
    }
    if (results.length) {
      setSummary(results);
      setSelected(new Set());
      setAccepted(new Set());
      void checkSubjectUpdates(true, true);
    }
  };

  const openQuiz = async (url: string) => {
    try {
      await Linking.openURL(url);
    } catch {
      setSummary([`Non riesco ad aprire il link: ${url}`]);
    }
  };

  const pdfDate = data.settings.pdfSubjectIndex?.dataPdf;

  return (
    <>
      <Screen title="Materie dal PDF" onBack={() => router.back()}>
        <Card tone="ink">
          <H2 color={colors.secondaryForeground}>Elenco dei quiz</H2>
          <P color={colors.inkSoft} style={{ fontSize: 14 }}>
            I link vengono controllati insieme, con un massimo di tre alla volta. Le domande nuove vengono aggiunte
            quando importi; le modifiche sostituiscono quelle presenti solo nelle materie che hai accettato.
          </P>
          {pdfDate ? (
            <P color={colors.inkSoft} style={{ fontSize: 13 }}>
              Elenco del {String(pdfDate).replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$3/$2/$1')} · {requestCount} link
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
                disabled={loading || requestCount === 0}
                onPress={() => void loadRows(true)}
              />
            </View>
            {loading && progress ? (
              <P color={colors.mutedForeground} style={{ fontSize: 13, textAlign: 'center' }}>
                Controllo {progress.completed} di {progress.total}…
              </P>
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
        {!requestCount ? (
          <Notice>Non hai ancora caricato un elenco PDF. Puoi farlo dalla schermata Materie.</Notice>
        ) : null}
        {rows.map((row, index) => {
          const plan = row.evaluation.plan;
          const modifications = row.evaluation.modified;
          const hasOnlyModifications =
            modifications > 0 && row.evaluation.added === 0 && row.evaluation.lessonCompleted === 0;
          const isAccepted = accepted.has(row.url);
          return (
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
                    <Feather
                      name={selected.has(row.url) ? 'check-square' : 'square'}
                      size={18}
                      color={selected.has(row.url) ? colors.primary : colors.mutedForeground}
                    />
                  </Pressable>
                ) : null}
                <View style={{ flex: 1, minWidth: 0, gap: 6 }}>
                  <H2>{index + 1}. {row.title}</H2>
                  <Label>
                    {row.status === 'loading'
                      ? 'In attesa del controllo…'
                      : row.status === 'new'
                        ? 'Nuova materia'
                        : row.status === 'updated'
                          ? 'Aggiornamento disponibile'
                          : row.status === 'current'
                            ? 'Nessuna differenza'
                            : row.status === 'error'
                              ? 'Controllo non riuscito'
                              : row.target
                                ? 'Già presente'
                                : 'Apri o importa il file'}
                  </Label>
                  {plan ? (
                    <P color={colors.mutedForeground} style={{ fontSize: 13 }}>
                      {row.evaluation.added} nuove · {modifications} modifiche da decidere
                      {row.evaluation.missing > 0 ? ` · ${row.evaluation.missing} assenti online, restano nell’app` : ''}
                    </P>
                  ) : null}
                  {row.evaluation.lessonCompleted > 0 ? (
                    <P color={colors.success} style={{ fontSize: 13 }}>
                      Lezioni completate: {row.evaluation.lessonCompleted} domande
                    </P>
                  ) : null}
                  {row.remote.parsed ? (
                    <P color={colors.mutedForeground} style={{ fontSize: 13 }}>
                      {row.remote.parsed.questions.filter((question) => !(question.lz > 0) && !question.lessonIds?.length).length}{' '}
                      domande senza lezione, non selezionabili per capitolo.
                    </P>
                  ) : null}
                  {hasOnlyModifications ? (
                    <P color={colors.mutedForeground} style={{ fontSize: 13 }}>
                      Solo modifiche ({modifications}): controlla e decidi.
                    </P>
                  ) : null}
                  {modifications > 0 && row.target ? (
                    <View style={{ gap: 7 }}>
                      <Btn
                        title={`Mostra le ${modifications} modifiche`}
                        small
                        variant="ghost"
                        icon="eye"
                        onPress={() => setDiffUrl(row.url)}
                      />
                      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 7 }}>
                        <Btn
                          title={isAccepted ? 'Modifiche accettate' : 'Accetta modifiche'}
                          small
                          icon={isAccepted ? 'check' : 'check-circle'}
                          onPress={() => acceptModifications(row)}
                        />
                        <Btn
                          title="Ignora modifiche"
                          small
                          variant="ghost"
                          onPress={() => ignoreModifications(row)}
                        />
                      </View>
                    </View>
                  ) : null}
                  {row.evaluation.ignoredModified > 0 && row.target ? (
                    <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                      <P color={colors.mutedForeground} style={{ fontSize: 12.5 }}>
                        {row.evaluation.ignoredModified} modifiche ignorate
                      </P>
                      <Btn
                        title="Ripristina"
                        small
                        variant="ghost"
                        onPress={() => restoreIgnored(row.target!.id)}
                      />
                    </View>
                  ) : null}
                  {row.remote.error ? (
                    <Notice tone="danger">
                      <P style={{ fontSize: 14, lineHeight: 20 }}>{row.remote.error}</P>
                      <Text
                        onPress={() => void loadRows(true, row.url)}
                        style={{ color: colors.destructive, fontFamily: fonts.bodyBold, marginTop: 6 }}
                      >
                        Riprova questo link
                      </Text>
                    </Notice>
                  ) : null}
                  <Text numberOfLines={2} style={{ fontFamily: fonts.body, fontSize: 11.5, color: colors.mutedForeground }}>
                    {row.url}
                  </Text>
                  <Btn title="Apri il quiz" small variant="ghost" icon="external-link" onPress={() => void openQuiz(row.url)} />
                </View>
              </View>
            </Card>
          );
        })}
        <Btn title="Torna alle materie" variant="ghost" onPress={() => router.push('/subjects')} />
      </Screen>
      <Modal transparent visible={!!diffUrl} animationType="fade" onRequestClose={() => setDiffUrl(null)}>
        <View
          style={{
            flex: 1,
            justifyContent: 'center',
            padding: 18,
            backgroundColor: 'rgba(18, 20, 31, 0.58)',
          }}
        >
          <View
            style={{
              maxHeight: '92%',
              backgroundColor: colors.card,
              borderRadius: radius.base,
              padding: 18,
              gap: 12,
            }}
          >
            <H2>Confronto delle modifiche</H2>
            <P color={colors.mutedForeground} style={{ fontSize: 13 }}>
              Il segno verde indica la risposta corretta. Le domande non vengono sostituite finché non le accetti.
            </P>
            <ScrollView contentContainerStyle={{ gap: 14 }}>
              {diffPairs.map(({ old, next }) => (
                <View
                  key={`${old.id}-${contentKey(next)}`}
                  style={{ backgroundColor: colors.background, borderRadius: radius.base, padding: 12, gap: 11 }}
                >
                  <QuestionVersion label="ATTUALE" color={colors.destructive} question={old} />
                  <View style={{ height: 1, backgroundColor: colors.input }} />
                  <QuestionVersion label="NUOVA" color={colors.success} question={next} />
                </View>
              ))}
            </ScrollView>
            <Btn title="Chiudi" variant="ghost" onPress={() => setDiffUrl(null)} />
          </View>
        </View>
      </Modal>
    </>
  );
}

function replaceRow(rows: RemoteRow[], url: string, row: RemoteRow): RemoteRow[] {
  const index = rows.findIndex((item) => item.url === url);
  if (index < 0) return [...rows, row];
  const next = [...rows];
  next[index] = row;
  return next;
}
