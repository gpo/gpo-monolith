/** A receipt that is still valid: ISSUED, or LOST (issued, then reported
 *  lost by the contributor; EO status L). Same rule as the api's
 *  `isLiveReceiptStatus`. */
export function isLiveReceipt(status: string): boolean {
  return status === 'ISSUED' || status === 'LOST';
}
