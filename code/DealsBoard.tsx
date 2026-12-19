/**
 * Kanban board for one pipeline. Columns are virtualized and load more cards on scroll; cards move
 * between stages by drag & drop (pointer or keyboard) or the "Move to…" menu, with optimistic updates.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  pointerWithin,
  rectIntersection,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type Announcements,
  type CollisionDetection,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import type { BoardColumn, DealCard, Stage } from "@shared/modules/deals";
import { ApiError, http } from "../../lib/http";
import { useAuth } from "../../lib/auth";
import { fmtDate, fmtRelative, formatMoney } from "../../lib/format";
import { useErrorToast, usePipelines } from "../../lib/queries";
import { t } from "../../strings";
import { Avatar, EmptyState, ErrorBox, PageHeader, Skeleton, SkeletonList, Spinner } from "../../ui/basics";
import { Select, TextInput, Toggle } from "../../ui/fields";
import { UserSelect, useDebounced } from "../../ui/pickers";
import { useTitle } from "../../../useTitle";
import DealForm from "./DealForm";
import { LostReasonModal, MoveToMenu, StageDot, StatusBadge } from "./components";

type BoardData = { columns: BoardColumn[] };
type BoardParams = { pipelineId: string; q?: string; ownerId?: string; mine?: boolean; status: "open" | "all" };
type BoardKey = readonly ["board", BoardParams];

const LS_KEY = "crm.board.pipeline";
const CARD_H = 96;
const ROW_H = CARD_H + 8;

/** Ignore the click that some browsers fire right after a drop. */
let lastDragEndAt = 0;

function readStoredPipeline(): string | null {
  try {
    return localStorage.getItem(LS_KEY);
  } catch {
    return null;
  }
}
function storePipeline(id: string) {
  try {
    localStorage.setItem(LS_KEY, id);
  } catch {
    /* storage unavailable */
  }
}

function cardOf(a: { data: { current?: unknown } } | null | undefined): DealCard | null {
  return (a?.data.current as { card?: DealCard } | undefined)?.card ?? null;
}
function stageNameOf(o: { data: { current?: unknown } } | null | undefined): string {
  return (o?.data.current as { stageName?: string } | undefined)?.stageName ?? "";
}

/** Move a card between columns in cached board data (counts and totals included). */
function moveInBoard(data: BoardData, card: DealCard, target: Stage): BoardData {
  const moved: DealCard = { ...card, stageId: target.id, status: target.outcome, stageEnteredAt: new Date().toISOString(), rotting: false };
  return {
    columns: data.columns.map((col) => {
      if (col.stage.id === card.stageId) {
        return { ...col, items: col.items.filter((i) => i.id !== card.id), count: Math.max(0, col.count - 1), total: Math.max(0, col.total - card.value) };
      }
      if (col.stage.id === target.id) {
        return { ...col, items: [moved, ...col.items.filter((i) => i.id !== card.id)], count: col.count + 1, total: col.total + card.value };
      }
      return col;
    }),
  };
}

const collision: CollisionDetection = (args) => {
  const hits = pointerWithin(args);
  return hits.length ? hits : rectIntersection(args);
};

export default function Board() {
  useTitle(t.deals.boardTitle);
  const { can } = useAuth();
  const canEdit = can("deals.edit");
  const canCreate = can("deals.create");
  const qc = useQueryClient();
  const errorToast = useErrorToast();
  const [searchParams, setSearchParams] = useSearchParams();
  const pipelinesQ = usePipelines();
  const pipelines = pipelinesQ.data;

  // ----- pipeline selection (?pipeline= → last used → first) -----
  const [stored] = useState(readStoredPipeline);
  const requested = searchParams.get("pipeline") ?? stored;
  const pipeline = pipelines?.find((p) => p.id === requested) ?? pipelines?.[0] ?? null;
  const pipelineId = pipeline?.id ?? "";
  useEffect(() => {
    if (pipelineId) storePipeline(pipelineId);
  }, [pipelineId]);
  const selectPipeline = (id: string) => {
    storePipeline(id);
    setSearchParams(
      (prev) => {
        const n = new URLSearchParams(prev);
        n.set("pipeline", id);
        return n;
      },
      { replace: true },
    );
  };

  // ----- filters -----
  const [q, setQ] = useState("");
  const dq = useDebounced(q.trim(), 300);
  const [ownerId, setOwnerId] = useState<string | null>(null);
  const [mine, setMine] = useState(false);
  const [openOnly, setOpenOnly] = useState(false);
  const boardParams = useMemo<BoardParams>(
    () => ({ pipelineId, q: dq || undefined, ownerId: !mine && ownerId ? ownerId : undefined, mine: mine || undefined, status: openOnly ? "open" : "all" }),
    [pipelineId, dq, ownerId, mine, openOnly],
  );
  const boardKey = useMemo<BoardKey>(() => ["board", boardParams], [boardParams]);
  const board = useQuery({
    queryKey: boardKey,
    queryFn: () => http.get<BoardData>("/deals/board", boardParams),
    enabled: !!pipelineId,
  });
  const columns = board.data?.columns ?? [];

  // ----- new deal modal (also opened via ?new=1&contactId=&contactName=) -----
  const newFromUrl = searchParams.get("new") === "1";
  const [formOpen, setFormOpen] = useState(false);
  const urlContactId = searchParams.get("contactId");
  const initialContact = newFromUrl && urlContactId ? { id: urlContactId, name: searchParams.get("contactName") ?? "" } : null;
  const closeForm = () => {
    setFormOpen(false);
    if (newFromUrl) {
      setSearchParams(
        (prev) => {
          const n = new URLSearchParams(prev);
          n.delete("new");
          n.delete("contactId");
          n.delete("contactName");
          return n;
        },
        { replace: true },
      );
    }
  };

  // ----- moving deals -----
  const [announce, setAnnounce] = useState("");
  const [pendingLost, setPendingLost] = useState<{ card: DealCard; toStageId: string } | null>(null);
  const inflight = useRef(0);
  const stageById = useMemo(() => new Map((pipeline?.stages ?? []).map((s) => [s.id, s])), [pipeline]);

  const doMove = async (card: DealCard, toStageId: string, lost?: { lostReasonId: string; lostNote: string | null }) => {
    const target = stageById.get(toStageId);
    if (!target) return;
    inflight.current += 1;
    await qc.cancelQueries({ queryKey: ["board"] });
    const prev = qc.getQueryData<BoardData>(boardKey);
    qc.setQueryData<BoardData>(boardKey, (old) => (old ? moveInBoard(old, card, target) : old));
    try {
      await http.post(`/deals/${card.id}/move`, { stageId: toStageId, version: card.version, lostReasonId: lost?.lostReasonId ?? null, lostNote: lost?.lostNote ?? null });
      setAnnounce(t.deals.moved(card.title, target.name));
    } catch (e) {
      if (prev) qc.setQueryData(boardKey, prev);
      if (e instanceof ApiError && e.code === "lost_reason_required") setPendingLost({ card, toStageId });
      else errorToast(e);
    } finally {
      inflight.current -= 1;
      // Refresh from the server once no other optimistic move is pending (avoids clobbering it).
      if (inflight.current === 0) void qc.invalidateQueries({ queryKey: ["board"] });
      void qc.invalidateQueries({ queryKey: ["deal", card.id] });
      void qc.invalidateQueries({ queryKey: ["deals"] });
    }
  };

  const requestMove = (card: DealCard, toStageId: string) => {
    if (!canEdit || card.stageId === toStageId) return;
    const target = stageById.get(toStageId);
    if (!target) return;
    if (target.outcome === "lost") setPendingLost({ card, toStageId });
    else void doMove(card, toStageId);
  };

  // ----- drag & drop -----
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }), useSensor(KeyboardSensor));
  const [activeCard, setActiveCard] = useState<DealCard | null>(null);
  const onDragStart = (e: DragStartEvent) => setActiveCard(cardOf(e.active));
  const onDragEnd = (e: DragEndEvent) => {
    lastDragEndAt = Date.now();
    setActiveCard(null);
    const card = cardOf(e.active);
    const toStageId = (e.over?.data.current as { stageId?: string } | undefined)?.stageId;
    if (card && toStageId) requestMove(card, toStageId);
  };
  const announcements: Announcements = {
    onDragStart: ({ active }) => t.deals.dragStart(cardOf(active)?.title ?? ""),
    onDragOver: ({ active, over }) => (over ? t.deals.dragOver(cardOf(active)?.title ?? "", stageNameOf(over)) : t.deals.dragOverNone(cardOf(active)?.title ?? "")),
    onDragEnd: ({ active, over }) => (over ? t.deals.dragEnd(cardOf(active)?.title ?? "", stageNameOf(over)) : t.deals.dragEndNone(cardOf(active)?.title ?? "")),
    onDragCancel: ({ active }) => t.deals.dragCancel(cardOf(active)?.title ?? ""),
  };

  // ----- render -----
  const header = (
    <PageHeader
      title={t.deals.boardTitle}
      subtitle={t.deals.boardSubtitle}
      actions={
        <>
          <Link to="/admin/deals" className="btn-secondary">
            {t.deals.listView}
          </Link>
          {canCreate && (
            <button type="button" className="btn-primary" onClick={() => setFormOpen(true)}>
              + {t.deals.newDeal}
            </button>
          )}
        </>
      }
    />
  );

  if (pipelinesQ.isLoading) {
    return (
      <div>
        {header}
        <SkeletonList rows={6} />
      </div>
    );
  }
  if (pipelinesQ.error) {
    return (
      <div>
        {header}
        <ErrorBox error={pipelinesQ.error} onRetry={() => void pipelinesQ.refetch()} />
      </div>
    );
  }

  return (
    <div>
      {header}
      {!pipeline ? (
        <EmptyState title={t.deals.noPipelines} body={t.deals.noPipelinesBody} />
      ) : (
        <>
          <div className="mb-4 grid gap-3 sm:grid-cols-2 lg:flex lg:flex-wrap lg:items-end">
            <Select
              className="lg:w-56"
              label={t.deals.pipeline}
              value={pipelineId}
              onChange={(e) => selectPipeline(e.target.value)}
              options={(pipelines ?? []).map((p) => ({ value: p.id, label: p.name }))}
            />
            <TextInput className="lg:w-64" label={t.deals.searchDeals} type="search" placeholder={t.deals.searchPlaceholder} value={q} onChange={(e) => setQ(e.target.value)} />
            <div className="lg:w-52">
              <UserSelect
                label={t.deals.owner}
                value={mine ? null : ownerId}
                emptyLabel={t.deals.anyOwner}
                onChange={(id) => {
                  setOwnerId(id);
                  if (id) setMine(false);
                }}
              />
            </div>
            <div className="flex flex-wrap items-center gap-4 pb-2">
              <span className="flex items-center gap-2 text-sm text-slate-700">
                <Toggle
                  checked={mine}
                  label={t.deals.mine}
                  onChange={(v) => {
                    setMine(v);
                    if (v) setOwnerId(null);
                  }}
                />
                <span aria-hidden="true">{t.common.mine}</span>
              </span>
              <span className="flex items-center gap-2 text-sm text-slate-700">
                <Toggle checked={openOnly} label={t.deals.openOnly} onChange={setOpenOnly} />
                <span aria-hidden="true">{t.deals.openOnly}</span>
              </span>
              {board.isFetching && !board.isLoading && <Spinner className="h-4 w-4 text-teal-600" />}
            </div>
          </div>

          {columns.length > 1 && (
            <Select
              className="mb-3 md:hidden"
              label={t.deals.jumpToStage}
              value=""
              placeholder={t.deals.jumpToStage}
              options={columns.map((c) => ({ value: c.stage.id, label: `${c.stage.name} (${c.count})` }))}
              onChange={(e) => {
                if (e.target.value) document.getElementById(`col-${e.target.value}`)?.scrollIntoView({ behavior: "smooth", inline: "start", block: "nearest" });
              }}
            />
          )}

          <p className="sr-only" role="status" aria-live="polite">
            {announce}
          </p>

          {board.isLoading ? (
            <div className="flex gap-3 overflow-hidden" role="status" aria-label={t.common.loading}>
              {Array.from({ length: 4 }, (_, i) => (
                <div key={i} className="w-[85vw] max-w-xs shrink-0 space-y-2 rounded-2xl bg-slate-100/70 p-3 sm:w-72">
                  <Skeleton className="h-5 w-32" />
                  <Skeleton className="h-24" />
                  <Skeleton className="h-24" />
                </div>
              ))}
            </div>
          ) : board.error ? (
            <ErrorBox error={board.error} onRetry={() => void board.refetch()} />
          ) : (
            <DndContext
              sensors={sensors}
              collisionDetection={collision}
              onDragStart={onDragStart}
              onDragEnd={onDragEnd}
              onDragCancel={() => setActiveCard(null)}
              accessibility={{ announcements, screenReaderInstructions: { draggable: t.deals.dragInstructions } }}
            >
              <div className="-mx-4 flex snap-x snap-mandatory gap-3 overflow-x-auto px-4 pb-4 md:snap-none" aria-label={t.deals.boardLabel} role="group">
                {columns.map((col) => (
                  <ColumnView key={col.stage.id} column={col} stages={pipeline.stages} canEdit={canEdit} boardKey={boardKey} boardParams={boardParams} onMove={requestMove} />
                ))}
              </div>
              <DragOverlay>{activeCard ? <CardBody card={activeCard} overlay /> : null}</DragOverlay>
            </DndContext>
          )}

          <LostReasonModal
            open={!!pendingLost}
            dealTitle={pendingLost?.card.title ?? ""}
            onClose={() => setPendingLost(null)}
            onConfirm={(v) => {
              const p = pendingLost;
              setPendingLost(null);
              if (p) void doMove(p.card, p.toStageId, v);
            }}
          />
        </>
      )}

      {canCreate && (
        <DealForm
          open={formOpen || newFromUrl}
          onClose={closeForm}
          initialContact={initialContact}
          initialPipelineId={pipelineId || null}
          onSaved={() => void qc.invalidateQueries({ queryKey: ["board"] })}
        />
      )}
    </div>
  );
}

function ColumnView({
  column,
  stages,
  canEdit,
  boardKey,
  boardParams,
  onMove,
}: {
  column: BoardColumn;
  stages: Stage[];
  canEdit: boolean;
  boardKey: BoardKey;
  boardParams: BoardParams;
  onMove: (card: DealCard, toStageId: string) => void;
}) {
  const { stage, items, nextCursor } = column;
  const qc = useQueryClient();
  const errorToast = useErrorToast();
  const errorToastRef = useRef(errorToast);
  errorToastRef.current = errorToast;
  const { setNodeRef, isOver } = useDroppable({ id: `stage:${stage.id}`, data: { stageId: stage.id, stageName: stage.name } });
  const scrollRef = useRef<HTMLDivElement>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [failedCursor, setFailedCursor] = useState<string | null>(null);

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_H,
    overscan: 6,
    getItemKey: (i) => items[i]?.id ?? i,
  });
  const vItems = virtualizer.getVirtualItems();
  const lastIndex = vItems.length ? vItems[vItems.length - 1].index : -1;

  const loadMore = useCallback(async () => {
    if (!nextCursor) return;
    setLoadingMore(true);
    try {
      const page = await http.get<{ items: DealCard[]; nextCursor: string | null }>("/deals/board/column", { ...boardParams, stageId: stage.id, cursor: nextCursor });
      qc.setQueryData<BoardData>(boardKey, (old) =>
        old
          ? {
              columns: old.columns.map((c) => {
                if (c.stage.id !== stage.id) return c;
                const seen = new Set(c.items.map((i) => i.id));
                return { ...c, items: [...c.items, ...page.items.filter((i) => !seen.has(i.id))], nextCursor: page.nextCursor };
              }),
            }
          : old,
      );
      setFailedCursor(null);
    } catch (e) {
      setFailedCursor(nextCursor);
      errorToastRef.current(e);
    } finally {
      setLoadingMore(false);
    }
  }, [nextCursor, boardParams, stage.id, qc, boardKey]);

  useEffect(() => {
    if (nextCursor && !loadingMore && failedCursor !== nextCursor && lastIndex >= items.length - 3) void loadMore();
  }, [lastIndex, items.length, nextCursor, loadingMore, failedCursor, loadMore]);

  return (
    <section
      ref={setNodeRef}
      id={`col-${stage.id}`}
      aria-label={t.deals.columnLabel(stage.name, column.count)}
      className={`flex w-[85vw] max-w-xs shrink-0 snap-start flex-col rounded-2xl bg-slate-100/70 transition sm:w-72 ${isOver ? "ring-2 ring-teal-400" : ""}`}
    >
      <header className="px-3 pb-2 pt-3">
        <div className="flex items-center gap-2">
          <StageDot color={stage.color} />
          <h2 className="min-w-0 truncate text-sm font-semibold text-slate-900">{stage.name}</h2>
          <span className="rounded-full bg-white px-1.5 text-xs font-medium tabular-nums text-slate-600">{column.count}</span>
          {stage.outcome !== "open" && (
            <span className="ml-auto">
              <StatusBadge status={stage.outcome} />
            </span>
          )}
        </div>
        <p className="mt-0.5 text-xs font-medium tabular-nums text-slate-500">{formatMoney(column.total)}</p>
      </header>
      <div ref={scrollRef} className="h-[calc(100vh-330px)] min-h-[320px] overflow-y-auto px-2 pb-2">
        {items.length === 0 && !nextCursor ? (
          <p className="rounded-xl border border-dashed border-slate-300 p-4 text-center text-xs text-slate-500">{t.deals.emptyColumn}</p>
        ) : (
          <ul className="relative" style={{ height: virtualizer.getTotalSize() }}>
            {vItems.map((vi) => {
              const card = items[vi.index];
              if (!card) return null;
              return (
                <li key={card.id} className="absolute left-0 right-0 top-0" style={{ height: CARD_H, transform: `translateY(${vi.start}px)` }}>
                  <DraggableCard card={card} stages={stages} canEdit={canEdit} onMove={onMove} />
                </li>
              );
            })}
          </ul>
        )}
        {loadingMore && (
          <p className="flex items-center justify-center gap-2 py-2 text-xs text-slate-500" role="status">
            <Spinner /> {t.deals.loadingMore}
          </p>
        )}
        {!loadingMore && nextCursor && failedCursor === nextCursor && (
          <div className="flex justify-center py-2">
            <button type="button" className="btn-secondary py-1 text-xs" onClick={() => void loadMore()}>
              {t.common.loadMore}
            </button>
          </div>
        )}
      </div>
    </section>
  );
}

function DraggableCard({ card, stages, canEdit, onMove }: { card: DealCard; stages: Stage[]; canEdit: boolean; onMove: (card: DealCard, toStageId: string) => void }) {
  const navigate = useNavigate();
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, isDragging } = useDraggable({ id: card.id, data: { card }, disabled: !canEdit });
  return (
    <div
      ref={(el) => {
        setNodeRef(el);
        setActivatorNodeRef(el);
      }}
      {...attributes}
      {...listeners}
      aria-label={t.deals.dealCard(card.title)}
      className={`h-full rounded-xl outline-offset-2 ${isDragging ? "opacity-40" : ""}`}
      onClick={(e) => {
        if (Date.now() - lastDragEndAt < 300) return;
        if ((e.target as HTMLElement).closest("a,select,button,label")) return;
        navigate(`/admin/deals/${card.id}`);
      }}
    >
      <CardBody
        card={card}
        footer={canEdit ? <MoveToMenu stages={stages} currentStageId={card.stageId} dealTitle={card.title} onMove={(stageId) => onMove(card, stageId)} /> : null}
      />
    </div>
  );
}

function CardBody({ card, footer, overlay }: { card: DealCard; footer?: ReactNode; overlay?: boolean }) {
  const since = fmtRelative(card.stageEnteredAt);
  return (
    <div
      className={`flex h-[96px] flex-col justify-between overflow-hidden rounded-xl border bg-white p-2.5 shadow-sm transition ${overlay ? "rotate-1 cursor-grabbing border-teal-300 shadow-lg" : "cursor-pointer border-slate-200 hover:border-teal-300"}`}
    >
      <div className="flex items-start justify-between gap-2">
        <Link to={`/admin/deals/${card.id}`} className="min-w-0 truncate text-sm font-semibold text-slate-900 hover:text-teal-700" tabIndex={overlay ? -1 : undefined}>
          {card.title}
        </Link>
        <span className="shrink-0 text-sm font-semibold tabular-nums text-slate-900">{formatMoney(card.value)}</span>
      </div>
      <div className="flex items-center justify-between gap-2 text-xs text-slate-500">
        <span className="min-w-0 truncate">{card.contactName}</span>
        {card.expectedClose && <span className="shrink-0">{t.deals.expectedCloseShort(fmtDate(card.expectedClose))}</span>}
      </div>
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          {card.ownerName ? (
            <span title={card.ownerName} className="inline-flex">
              <Avatar name={card.ownerName} size="sm" />
              <span className="sr-only">{t.deals.ownerIs(card.ownerName)}</span>
            </span>
          ) : (
            <span className="sr-only">{t.deals.noOwner}</span>
          )}
          {card.rotting && (
            <span className="min-w-0 truncate rounded-md bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-800 ring-1 ring-amber-200" title={t.deals.rotting(since)}>
              <span aria-hidden="true">● </span>
              {t.deals.rotting(since)}
            </span>
          )}
        </div>
        {footer}
      </div>
    </div>
  );
}
