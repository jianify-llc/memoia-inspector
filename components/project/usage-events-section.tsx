"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import type { UsageEvents } from "@jianify/memoia";
import { listUsageEvents, USAGE_EVENTS_PAGE_SIZE } from "@/api/models/memoia";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { Project } from "@/types";

export type UsageEventItem = UsageEvents["events"][number];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function todayUtcDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function formatTokenCount(value: number | null | undefined): string {
  return typeof value === "number" ? value.toLocaleString() : "—";
}

function formatUtcTimestamp(value: string): string {
  return value.replace("T", " ").replace(/\.\d+Z$/, "Z");
}

export function UsageEventsTable({
  events,
  showUserId = true,
}: {
  events: UsageEventItem[];
  showUserId?: boolean;
}) {
  const t = useTranslations("project.usage.events");
  if (!events.length) {
    return <p className="text-sm text-muted-foreground">{t("empty")}</p>;
  }
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{t("columns.occurredAt")}</TableHead>
          {showUserId ? <TableHead>{t("columns.userId")}</TableHead> : null}
          <TableHead>{t("columns.kind")}</TableHead>
          <TableHead>{t("columns.model")}</TableHead>
          <TableHead>{t("columns.serviceTier")}</TableHead>
          <TableHead className="text-right">{t("columns.input")}</TableHead>
          <TableHead className="text-right">{t("columns.output")}</TableHead>
          <TableHead className="text-right">{t("columns.cached")}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {events.map((event) => (
          <TableRow key={event.id}>
            <TableCell className="font-mono text-xs" title={event.occurred_at}>
              {formatUtcTimestamp(event.occurred_at)}
            </TableCell>
            {showUserId ? (
              <TableCell className="font-mono text-xs">{event.user_id}</TableCell>
            ) : null}
            <TableCell>
              <Badge variant="outline">{event.kind}</Badge>
            </TableCell>
            <TableCell className="font-mono text-xs">{event.model ?? "—"}</TableCell>
            <TableCell className="text-xs">
              {event.service_tier ? (
                <Badge variant="secondary">{event.service_tier}</Badge>
              ) : (
                "—"
              )}
            </TableCell>
            <TableCell className="text-right font-mono text-xs tabular-nums">
              {formatTokenCount(event.input_tokens)}
            </TableCell>
            <TableCell className="text-right font-mono text-xs tabular-nums">
              {formatTokenCount(event.output_tokens)}
            </TableCell>
            <TableCell className="text-right font-mono text-xs tabular-nums">
              <span className="inline-flex items-center justify-end gap-1.5">
                {formatTokenCount(event.cached_tokens)}
                {event.usage_valid === false ? (
                  <Badge variant="destructive">{t("usageInvalid")}</Badge>
                ) : null}
              </span>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

type EventsState = {
  owner: string;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  events: UsageEventItem[];
  nextCursor: string | null;
  firstRecordedDate: string | null;
};

export function UsageEventsSection({ project }: { project: Project }) {
  const t = useTranslations("project.usage.events");
  const owner = `${project.endpoint_url}\0${project.project_id || ""}\0${project.endpoint_token}`;
  const [dateInput, setDateInput] = useState(todayUtcDate);
  const [userIdInput, setUserIdInput] = useState("");
  const [filterError, setFilterError] = useState<string | null>(null);
  const [applied, setApplied] = useState(() => ({ date: todayUtcDate(), userId: "", revision: 0 }));
  const [state, setState] = useState<EventsState>({
    owner,
    loading: true,
    loadingMore: false,
    error: null,
    events: [],
    nextCursor: null,
    firstRecordedDate: null,
  });
  const moreController = useRef<AbortController | null>(null);

  useEffect(() => {
    moreController.current?.abort();
    moreController.current = null;
    const controller = new AbortController();
    setState({
      owner,
      loading: true,
      loadingMore: false,
      error: null,
      events: [],
      nextCursor: null,
      firstRecordedDate: null,
    });
    const query = {
      date: applied.date,
      limit: USAGE_EVENTS_PAGE_SIZE,
      ...(applied.userId ? { user_id: applied.userId } : {}),
    };
    void listUsageEvents(
      { endpoint: project.endpoint_url, projectId: project.project_id || "" },
      query,
      controller.signal
    )
      .then((res) => {
        if (controller.signal.aborted) return;
        if (res.code !== 0 || !res.data) {
          setState({
            owner,
            loading: false,
            loadingMore: false,
            error: res.message || t("unavailable"),
            events: [],
            nextCursor: null,
            firstRecordedDate: null,
          });
          return;
        }
        setState({
          owner,
          loading: false,
          loadingMore: false,
          error: null,
          events: res.data.events,
          nextCursor: res.data.next_cursor,
          firstRecordedDate: res.data.first_recorded_date ?? null,
        });
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setState({
          owner,
          loading: false,
          loadingMore: false,
          error: t("unavailable"),
          events: [],
          nextCursor: null,
          firstRecordedDate: null,
        });
      });
    return () => {
      controller.abort();
      moreController.current?.abort();
    };
  }, [owner, project.endpoint_url, project.project_id, applied, t]);

  const current = state.owner === owner
    ? state
    : { owner, loading: true, loadingMore: false, error: null, events: [], nextCursor: null, firstRecordedDate: null };

  const submitFilter = () => {
    const trimmedUserId = userIdInput.trim();
    if (trimmedUserId && !UUID_PATTERN.test(trimmedUserId)) {
      setFilterError(t("invalidUserId"));
      return;
    }
    setFilterError(null);
    setApplied((prev) => ({ date: dateInput, userId: trimmedUserId, revision: prev.revision + 1 }));
  };

  const loadMore = async () => {
    if (!current.nextCursor || current.loading || current.loadingMore) return;
    moreController.current?.abort();
    const controller = new AbortController();
    moreController.current = controller;
    setState((prev) => (prev.owner === owner ? { ...prev, loadingMore: true, error: null } : prev));
    try {
      const res = await listUsageEvents(
        { endpoint: project.endpoint_url, projectId: project.project_id || "" },
        {
          date: applied.date,
          limit: USAGE_EVENTS_PAGE_SIZE,
          cursor: current.nextCursor,
          ...(applied.userId ? { user_id: applied.userId } : {}),
        },
        controller.signal
      );
      if (controller.signal.aborted) return;
      if (res.code !== 0 || !res.data) {
        setState((prev) => (prev.owner === owner ? { ...prev, loadingMore: false, error: res.message || t("unavailable") } : prev));
        return;
      }
      const next = res.data;
      setState((prev) =>
        prev.owner === owner
          ? {
              ...prev,
              loadingMore: false,
              error: null,
              events: [...prev.events, ...next.events],
              nextCursor: next.next_cursor,
            }
          : prev
      );
    } catch {
      if (controller.signal.aborted) return;
      setState((prev) => (prev.owner === owner ? { ...prev, loadingMore: false, error: t("unavailable") } : prev));
    }
  };

  return (
    <Card>
      <CardHeader className="gap-1">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <CardTitle className="text-base">{t("title")}</CardTitle>
          {current.firstRecordedDate ? (
            <span className="text-xs text-muted-foreground">
              {t("earliestDate", { date: current.firstRecordedDate })}
            </span>
          ) : null}
        </div>
        <CardDescription>{t("description")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            submitFilter();
          }}
        >
          <label className="space-y-1 text-sm">
            <span className="block text-xs text-muted-foreground">{t("dateLabel")}</span>
            <Input
              type="date"
              required
              value={dateInput}
              onChange={(event) => setDateInput(event.target.value)}
              className="w-40"
            />
          </label>
          <label className="min-w-64 flex-1 space-y-1 text-sm">
            <span className="block text-xs text-muted-foreground">{t("userIdLabel")}</span>
            <Input
              value={userIdInput}
              placeholder={t("userIdPlaceholder")}
              onChange={(event) => {
                setUserIdInput(event.target.value);
                if (filterError) setFilterError(null);
              }}
              className="font-mono text-xs"
            />
          </label>
          <Button type="submit" variant="outline" disabled={current.loading || current.loadingMore}>
            {t("apply")}
          </Button>
          {userIdInput || applied.userId ? (
            <Button
              type="button"
              variant="ghost"
              disabled={current.loading || current.loadingMore}
              onClick={() => {
                setUserIdInput("");
                setFilterError(null);
                setApplied((prev) => ({ date: dateInput, userId: "", revision: prev.revision + 1 }));
              }}
            >
              {t("clear")}
            </Button>
          ) : null}
        </form>
        {filterError ? (
          <p role="alert" className="text-sm text-destructive">{filterError}</p>
        ) : null}
        {current.error ? (
          <p role="alert" className="text-sm text-destructive">{current.error}</p>
        ) : null}
        {current.loading ? (
          <p aria-busy="true" className="text-sm text-muted-foreground">{t("loading")}</p>
        ) : !current.error || current.events.length > 0 ? (
          <>
            <UsageEventsTable events={current.events} />
            {current.nextCursor ? (
              <div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={current.loadingMore}
                  onClick={() => void loadMore()}
                >
                  {current.loadingMore ? t("loading") : t("loadMore")}
                </Button>
              </div>
            ) : null}
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}
