/**
 * Risk label and disclaimer placeholder for the wallet UI.
 *
 * Requirement (Spencer, voice, 2027-01-01, via BOB): Stranded ships as the original rescue
 * tool, at users' own risk, open source and unaudited. The label shows before Connect wallet
 * and again right before the sign button.
 */

/** Exact label text. Do not reword. */
export const UNAUDITED_LABEL = "Unaudited, use at your own risk";

/**
 * Placeholder for the full disclaimer. Lawyer is finalizing the text; do not write legal text here.
 * Lawyer's site draft (not in this repo, not published): /workspace/stranded-legal/stranded-disclaimer-site.md
 * When Lawyer's text is approved, replace this placeholder with it in one place.
 */
export const FULL_DISCLAIMER_PLACEHOLDER = "Full disclaimer: coming soon";
/** Path of Lawyer's disclaimer draft that the placeholder points to. */
export const FULL_DISCLAIMER_SOURCE = "/workspace/stranded-legal/stranded-disclaimer-site.md";

export function UnauditedLabel({ place }: { place: "before-connect" | "before-sign" }) {
  return (
    <p className="unaudited-label" role="note" data-testid="unaudited-label" data-place={place}>
      {UNAUDITED_LABEL}
    </p>
  );
}

export function DisclaimerPlaceholder() {
  return (
    <p
      className="disclaimer-slot"
      data-testid="disclaimer-slot"
      data-disclaimer-source={FULL_DISCLAIMER_SOURCE}
    >
      {FULL_DISCLAIMER_PLACEHOLDER}
    </p>
  );
}
