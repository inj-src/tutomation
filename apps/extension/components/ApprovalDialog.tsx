import { useState } from "react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import type { Approval, Decision, DecisionAction } from "@/lib/messages"

/** Below this the solver's confidence is shown as a warning. */
const LOW_CONFIDENCE = 0.6

export function ApprovalDialog(props: {
  approval: Approval
  open: boolean
  onOpenChange: (open: boolean) => void
  onDecide: (decision: Decision) => void
  /** The shadow-root element the dialog portals into. */
  container: HTMLElement
}) {
  const { approval } = props
  const [zoomed, setZoomed] = useState(false)
  const decide = (action: DecisionAction) => props.onDecide({ action })

  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent
        container={props.container}
        // The portal's CSS reaches our host element and wins over :host, so the font is set here.
        className="flex h-[92vh] w-[96vw] max-w-none flex-col gap-0 p-0 font-sans text-sm text-foreground antialiased sm:max-w-[min(96vw,1400px)]"
        onInteractOutside={(event) => event.preventDefault()}
        // No description: the solver's summary is not shown (radix warns unless this is explicit).
        aria-describedby={undefined}
      >
        <DialogHeader className="border-b px-5 py-3">
          <DialogTitle className="flex flex-wrap items-center gap-2 text-base">
            Review script {approval.scriptId}
            <span className="font-normal text-muted-foreground">{approval.label}</span>
            <Badge variant={approval.confidence < LOW_CONFIDENCE ? "destructive" : "secondary"}>confidence {approval.confidence}</Badge>
            {approval.flags.map((flag) => (
              <Badge key={flag} variant="destructive">
                {flag}
              </Badge>
            ))}
          </DialogTitle>
        </DialogHeader>

        <div className="grid min-h-0 flex-1 grid-cols-2 gap-px bg-border">
          <section className="min-h-0 overflow-auto bg-background p-3">
            <h3 className="mb-2 text-xs font-medium tracking-wide text-muted-foreground uppercase">Question &amp; sample answer</h3>
            <img src={approval.reference} alt="Question and sample answer" className="w-full" />
          </section>
          <section className="min-h-0 overflow-auto bg-background p-3">
            <h3 className="mb-2 flex items-center justify-between text-xs font-medium tracking-wide text-muted-foreground uppercase">
              Annotated script
              <Button variant="link" size="sm" className="h-auto p-0 text-xs normal-case" onClick={() => setZoomed((z) => !z)}>
                {zoomed ? "Fit width" : "Actual size"}
              </Button>
            </h3>
            <div className="space-y-3">
              {approval.pages.map((page, i) => (
                <img key={i} src={page} alt={`Annotated page ${i + 1}`} className={zoomed ? "max-w-none" : "w-full"} />
              ))}
            </div>
          </section>
        </div>

        <DialogFooter className="flex-row items-center justify-between gap-3 border-t px-5 py-3 sm:justify-between">
          <p className="text-sm">
            <span className="font-medium">
              {approval.marks}/{approval.maxMarks}
            </span>{" "}
            <span className="text-xs text-muted-foreground">Submitting to the portal is not enabled yet: Approve only records your decision.</span>
          </p>
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => decide("skip")}>
              Skip
            </Button>
            <Button variant="secondary" onClick={() => decide("resolve")}>
              Re-solve
            </Button>
            <Button onClick={() => decide("approve")}>Approve</Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
