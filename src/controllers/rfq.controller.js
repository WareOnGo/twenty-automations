import { parseRfq } from "../services/rfq.service.js";
import { createOpportunityFromData } from "../services/twenty.service.js";
import { findUserByPhone } from "../services/users.service.js";

export async function processRfq(req, res) {
  const { rfq, senderNumber } = req.body;

  if (!rfq) {
    return res.status(400).json({ error: "Missing 'rfq' field in request body" });
  }

  try {
    const parsed = await parseRfq(rfq);

    // Resolve the WhatsApp sender to a Twenty workspace member so the
    // opportunity is attributed to whoever actually sent the RFQ. If we
    // can't resolve them (unknown number, or known number with no Twenty
    // mapping yet), let Twenty default to the API key — don't drop the RFQ.
    if (senderNumber) {
      const user = await findUserByPhone(senderNumber);
      if (user?.twenty_user_id) {
        parsed.createdBy = {
          source: "MANUAL",
          workspaceMemberId: user.twenty_user_id,
          name: user.name,
        };
      } else {
        console.warn(
          `[rfq] no twenty mapping for sender (matched=${Boolean(user)})`
        );
      }
    }

    const result = await createOpportunityFromData(parsed);
    res.status(201).json({ parsed, crm: result });
  } catch (err) {
    const status = Number.isInteger(err.status) && err.status >= 400 && err.status <= 599 ? err.status : 500;
    // Provider errors can echo credentials, RFQs and contact details. Keep both
    // the HTTP response and production logs independent of provider bodies.
    console.error(`[rfq] create failed: status=${status}`);
    res.status(status).json({
      error: status >= 500 ? "Internal server error" : "RFQ request failed",
    });
  }
}
