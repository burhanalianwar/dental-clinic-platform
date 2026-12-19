import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import type { Service } from "@shared/schemas";
import { ApiError, api } from "../api";
import { DatePicker } from "../components/DatePicker";
import { AlertIcon, CalendarIcon, ClockIcon, ToothIcon } from "../components/Icons";
import { PatientForm, type PatientDetails } from "../components/PatientForm";
import { ServicePicker } from "../components/ServicePicker";
import { SlotGrid } from "../components/SlotGrid";
import { StepIndicator } from "../components/StepIndicator";
import { useToast } from "../components/Toast";
import { useClinic } from "../clinic";
import { formatDate, formatDuration, formatTime, nowInZone, telHref } from "../format";
import { useTitle } from "../useTitle";

const STEPS = ["Service", "Date", "Time", "Your details"];
export const LAST_BOOKING_KEY = "lastBooking";

export default function Book() {
  const clinic = useClinic();
  const toast = useToast();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  useTitle("Book an appointment");

  const now = nowInZone(clinic.timezone);
  const today = now.toISODate()!;
  const minMonth = now.toFormat("yyyy-MM");
  const maxMonth = now.plus({ days: clinic.maxDaysAhead }).toFormat("yyyy-MM");

  const preselected = clinic.services.find((s) => s.id === params.get("service")) ?? null;
  const [step, setStep] = useState(preselected ? 2 : 1);
  const [service, setService] = useState<Service | null>(preselected);
  const [month, setMonth] = useState(minMonth);
  const [date, setDate] = useState<string | null>(null);
  const [slot, setSlot] = useState<string | null>(null);
  // Optional prefill (e.g. "Book appointment" from a CRM contact): ?name=&phone=&email=
  const [details, setDetails] = useState<PatientDetails>(() => ({
    name: params.get("name") ?? "",
    phone: params.get("phone") ?? "",
    email: params.get("email") ?? "",
    notes: "",
  }));

  const [days, setDays] = useState<Set<string>>(new Set());
  const [daysLoading, setDaysLoading] = useState(false);
  const [slots, setSlots] = useState<string[]>([]);
  const [slotsLoading, setSlotsLoading] = useState(false);
  const [slotsKey, setSlotsKey] = useState(0);
  const [daysKey, setDaysKey] = useState(0);
  const [loadError, setLoadError] = useState<ApiError | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [serverErrors, setServerErrors] = useState<Partial<Record<keyof PatientDetails, string>>>({});

  // Coming back to this tab (e.g. after changing settings in /admin): refresh days and slots.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      setDaysKey((k) => k + 1);
      setSlotsKey((k) => k + 1);
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, []);

  // Keep the chosen service in sync if its name/duration/price was edited.
  useEffect(() => {
    setService((s) => (s ? (clinic.services.find((x) => x.id === s.id) ?? s) : s));
  }, [clinic.services]);

  // Step 2: which days in the month have free slots
  useEffect(() => {
    if (step !== 2 || !service) return;
    let cancelled = false;
    setDaysLoading(true);
    setLoadError(null);
    api
      .days(month, service.id)
      .then((r) => !cancelled && setDays(new Set(r.days)))
      .catch((e: ApiError) => !cancelled && setLoadError(e))
      .finally(() => !cancelled && setDaysLoading(false));
    return () => {
      cancelled = true;
    };
  }, [step, service, month, daysKey]);

  // Step 3: free start times for the chosen day
  useEffect(() => {
    if (step !== 3 || !service || !date) return;
    let cancelled = false;
    setSlotsLoading(true);
    setLoadError(null);
    api
      .slots(date, service.id)
      .then((r) => !cancelled && setSlots(r.slots))
      .catch((e: ApiError) => !cancelled && setLoadError(e))
      .finally(() => !cancelled && setSlotsLoading(false));
    return () => {
      cancelled = true;
    };
  }, [step, service, date, slotsKey]);

  function goTo(n: number) {
    setStep(n);
    setLoadError(null);
    requestAnimationFrame(() => document.getElementById("step-heading")?.focus());
  }

  async function submit(values: PatientDetails) {
    if (!service || !slot) return;
    setSubmitting(true);
    setServerErrors({});
    try {
      const res = await api.book({
        serviceId: service.id,
        start: slot,
        name: values.name.trim(),
        phone: values.phone.trim(),
        email: values.email.trim() || undefined,
        notes: values.notes.trim() || undefined,
      });
      try {
        sessionStorage.setItem(
          LAST_BOOKING_KEY,
          JSON.stringify({ ...res, patientName: values.name.trim(), email: values.email.trim() }),
        );
      } catch {
        /* storage unavailable — confirmation page falls back to router state */
      }
      navigate("/confirmation", { state: { ...res, patientName: values.name.trim(), email: values.email.trim() } });
    } catch (e) {
      const err = e as ApiError;
      if (err.status === 409) {
        toast(err.message, "error");
        setSlot(null);
        setSlotsKey((k) => k + 1);
        goTo(3);
      } else if (err.status === 400 && err.field && err.field in details) {
        setServerErrors({ [err.field]: err.message });
      } else if (err.status === 400 && err.field === "start") {
        toast(err.message, "error");
        setSlot(null);
        setSlotsKey((k) => k + 1);
        goTo(3);
      } else {
        toast(err.message, "error");
      }
    } finally {
      setSubmitting(false);
    }
  }

  const unavailable = loadError?.status === 503;

  return (
    <div className="container-page max-w-3xl py-10 sm:py-14">
      <h1 className="text-3xl font-bold text-slate-900">Book an appointment</h1>
      <p className="mt-2 text-slate-600">It only takes a minute.</p>

      <div className="mt-8">
        <StepIndicator steps={STEPS} current={step} />
      </div>

      {service && step > 1 && (
        <div className="mt-6 flex flex-wrap gap-x-5 gap-y-2 rounded-xl bg-slate-50 px-4 py-3 text-sm text-slate-600">
          <span className="flex items-center gap-1.5">
            <ToothIcon className="h-4 w-4 text-teal-600" /> {service.name}
          </span>
          {date && step > 2 && (
            <span className="flex items-center gap-1.5">
              <CalendarIcon className="h-4 w-4 text-teal-600" /> {formatDate(date, clinic.timezone)}
            </span>
          )}
          {slot && step > 3 && (
            <span className="flex items-center gap-1.5">
              <ClockIcon className="h-4 w-4 text-teal-600" /> {formatTime(slot, clinic.timezone)}
            </span>
          )}
        </div>
      )}

      <section className="mt-8" aria-labelledby="step-heading">
        {loadError && (
          <div className="mb-6 flex gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900" role="alert">
            <AlertIcon className="mt-0.5 h-5 w-5 shrink-0" />
            <div>
              {unavailable ? (
                <>
                  <p className="font-semibold">Online booking is temporarily unavailable.</p>
                  <p className="mt-1">
                    Please call us at{" "}
                    <a href={telHref(clinic.phone)} className="font-semibold underline">
                      {clinic.phone}
                    </a>{" "}
                    to book your appointment.
                  </p>
                </>
              ) : (
                <>
                  <p className="font-semibold">Something went wrong.</p>
                  <p className="mt-1">{loadError.message}</p>
                  <button
                    className="mt-2 font-semibold underline"
                    onClick={() => (step === 3 ? setSlotsKey((k) => k + 1) : setDaysKey((k) => k + 1))}
                  >
                    Try again
                  </button>
                </>
              )}
            </div>
          </div>
        )}

        {step === 1 && (
          <>
            <h2 id="step-heading" tabIndex={-1} className="mb-4 text-xl font-semibold text-slate-900">
              Choose a service
            </h2>
            <ServicePicker
              services={clinic.services}
              selectedId={service?.id ?? null}
              onSelect={(s) => {
                setService(s);
                setDate(null);
                setSlot(null);
                goTo(2);
              }}
            />
          </>
        )}

        {step === 2 && service && (
          <>
            <h2 id="step-heading" tabIndex={-1} className="mb-4 text-xl font-semibold text-slate-900">
              Choose a date
            </h2>
            <DatePicker
              month={month}
              minMonth={minMonth}
              maxMonth={maxMonth}
              availableDays={days}
              loading={daysLoading}
              selected={date}
              today={today}
              onMonthChange={setMonth}
              onSelect={(d) => {
                setDate(d);
                setSlot(null);
                goTo(3);
              }}
            />
            {!daysLoading && !loadError && days.size === 0 && (
              <p className="mt-4 text-sm text-slate-500">
                No free days left in this month{month < maxMonth ? " — try the next month." : "."}
              </p>
            )}
            <div className="mt-6">
              <button className="btn-secondary" onClick={() => goTo(1)}>
                Back
              </button>
            </div>
          </>
        )}

        {step === 3 && service && date && (
          <>
            <h2 id="step-heading" tabIndex={-1} className="mb-1 text-xl font-semibold text-slate-900">
              Choose a time
            </h2>
            <p className="mb-5 text-sm text-slate-500">
              {formatDate(date, clinic.timezone)} · {formatDuration(service.durationMin)} appointment
            </p>
            {!loadError && (
              <SlotGrid
                slots={slots}
                loading={slotsLoading}
                selected={slot}
                timezone={clinic.timezone}
                onSelect={(s) => {
                  setSlot(s);
                  goTo(4);
                }}
              />
            )}
            <div className="mt-6">
              <button className="btn-secondary" onClick={() => goTo(2)}>
                Back
              </button>
            </div>
          </>
        )}

        {step === 4 && service && date && slot && (
          <>
            <h2 id="step-heading" tabIndex={-1} className="mb-4 text-xl font-semibold text-slate-900">
              Your details
            </h2>
            <div className="card mb-6 border-teal-100 bg-teal-50/50 p-5">
              <h3 className="text-sm font-semibold uppercase tracking-wide text-teal-800">Booking summary</h3>
              <dl className="mt-3 grid gap-2 text-sm sm:grid-cols-[8rem_1fr]">
                <dt className="text-slate-500">Service</dt>
                <dd className="font-medium text-slate-900">
                  {service.name} <span className="font-normal text-slate-500">({service.price})</span>
                </dd>
                <dt className="text-slate-500">Date</dt>
                <dd className="font-medium text-slate-900">{formatDate(slot, clinic.timezone)}</dd>
                <dt className="text-slate-500">Time</dt>
                <dd className="font-medium text-slate-900">
                  {formatTime(slot, clinic.timezone)} ({formatDuration(service.durationMin)})
                </dd>
                <dt className="text-slate-500">With</dt>
                <dd className="font-medium text-slate-900">{clinic.doctorName}</dd>
              </dl>
            </div>
            <PatientForm
              initial={details}
              submitting={submitting}
              serverErrors={serverErrors}
              onChange={(v) => {
                setDetails(v);
                if (Object.keys(serverErrors).length) setServerErrors({});
              }}
              onSubmit={submit}
              onBack={() => goTo(3)}
            />
          </>
        )}
      </section>
    </div>
  );
}
