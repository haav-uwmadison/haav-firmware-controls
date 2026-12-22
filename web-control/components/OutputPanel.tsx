import { CheckIcon } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Slider } from "@/components/ui/slider";
import { BipolarGauge } from "@/components/BipolarGauge";
import { Panel, StatusText } from "@/components/Panel";
import { nextStep, outputStatus, type Step } from "@/components/mission-view";
import { MAX_MOTOR_SPAN, MIN_MOTOR_SPAN, PWM_NEUTRAL, type BoatPwm, type MotorReverse } from "@/lib/boat-control";
import type { OutputPhase } from "@/lib/mission-controller";
import { cn } from "@/lib/utils";

type Props = {
  phase: OutputPhase;
  pwm: BoatPwm;
  overridesSent: number;
  heartbeatsSent: number;
  /** max PWM deviation from 1500 for the motors, in µs */
  motorSpan: number;
  onMotorSpanChange: (span: number) => void;
  /** which motors have their PWM direction flipped */
  motorReverse: MotorReverse;
  onMotorReverseChange: (motor: keyof MotorReverse, reverse: boolean) => void;
  steps: Step[];
  /** the compact phone view shows the numbers but offers no controls */
  readOnly: boolean;
  format: (n: number) => string;
  className?: string;
};

/** Flips one motor's PWM so stick forward sends it below 1500 µs. Takes effect on the next override, even while sending. */
function ReverseToggle({ id, checked, onChange }: { id: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return <div className="flex items-center gap-2" title={`Stick forward sends PWM ${checked ? "below" : "above"} 1500 µs`}>
    {/* Plex Sans sits low in its line box, so centre the box on the x-height rather than the em box. */}
    <Checkbox id={id} aria-label="Reverse motor" checked={checked} onCheckedChange={v => onChange(v === true)} className="relative top-[1px]" />
    <Label htmlFor={id} className="text-xs font-normal text-muted-foreground"><span>Reverse<span className="max-[1359px]:hidden"> motor</span></span></Label>
  </div>;
}

/** What is left to do before the boat can be driven; disappears once output is running. */
function Checklist({ steps }: { steps: Step[] }) {
  const next = nextStep(steps);
  if (!next) return null;
  return <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1 border-t border-border/70 px-4 py-2" data-testid="next-step">
    <ol className="m-0 flex list-none items-center gap-3 p-0 text-xs">
      {steps.map((step, i) => <li key={step.label} className={cn("flex items-center gap-1.5", step.done ? "text-foreground/80" : step === next ? "text-foreground" : "text-muted-foreground")}>
        <span className={cn("flex size-4 items-center justify-center rounded-full border text-[10px]", step.done ? "border-ok/60 bg-ok/15 text-ok-foreground" : step === next ? "border-foreground/60" : "border-border")}>
          {step.done ? <CheckIcon className="size-2.5" aria-label="done" /> : i + 1}
        </span>{step.label}
      </li>)}
    </ol>
    <span className="text-xs text-muted-foreground">Next: {next.hint}</span>
  </div>;
}

/** The three outputs the Pixhawk is being told to drive, the power limit, and what is left to do before driving. */
export function OutputPanel({ phase, pwm, overridesSent, heartbeatsSent, motorSpan, onMotorSpanChange, motorReverse, onMotorReverseChange, steps, readOnly, format, className }: Props) {
  const status = outputStatus(phase);
  const live = phase === "sending";
  return <Panel className={className} title="Output"
    meta={<>
      <span className="tabular font-mono text-[11px] text-muted-foreground">Overrides {format(overridesSent)} · Heartbeats {format(heartbeatsSent)}</span>
      <StatusText tone={status.tone} live>{phase === "stopped" ? "Stopped · failsafe in 1 s" : phase === "sending" ? "Sending RC override · 20 Hz" : status.label}</StatusText>
    </>}>
    <div className="grid grid-cols-1 gap-5 px-4 pt-2 pb-4 md:grid-cols-3 md:gap-0 md:divide-x md:divide-border/70 [&>*]:md:px-4 [&>*:first-child]:md:pl-0 [&>*:last-child]:md:pr-0">
      <BipolarGauge label="Left motor · RC1" value={pwm.left} live={live} color="var(--series-left)" leftLabel="1000 rev" rightLabel="fwd 2000" limit={motorSpan}
        action={readOnly ? undefined : <ReverseToggle id="reverse-left" checked={motorReverse.left} onChange={v => onMotorReverseChange("left", v)} />} />
      <BipolarGauge label="Right motor · RC3" value={pwm.right} live={live} color="var(--series-right)" leftLabel="1000 rev" rightLabel="fwd 2000" limit={motorSpan}
        action={readOnly ? undefined : <ReverseToggle id="reverse-right" checked={motorReverse.right} onChange={v => onMotorReverseChange("right", v)} />} />
      <BipolarGauge label="Rudder · RC6" value={pwm.rudder} live={live} color="var(--series-rudder)" leftLabel="left 1000" rightLabel="right 2000" />
    </div>
    <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-border/70 px-4 py-2.5">
      <label htmlFor="motor-span" className="text-xs text-muted-foreground">Motor power limit</label>
      {!readOnly && <Slider id="motor-span" className="max-w-md min-w-40 flex-1" min={MIN_MOTOR_SPAN} max={MAX_MOTOR_SPAN} step={10} value={[motorSpan]} onValueChange={([v]) => onMotorSpanChange(v)} aria-label="Motor power limit in microseconds from neutral" />}
      <span className="tabular font-mono text-[13px] font-medium">{PWM_NEUTRAL - motorSpan} – {PWM_NEUTRAL + motorSpan} µs <span className="text-muted-foreground">(±{motorSpan})</span></span>
      {!readOnly && <span className="text-xs text-muted-foreground">Full stick sends this PWM, to both motors, even while sending. The rudder is not limited.</span>}
    </div>
    {!readOnly && <Checklist steps={steps} />}
  </Panel>;
}
