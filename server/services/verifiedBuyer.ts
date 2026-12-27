// The POS-created identity retains its own contact ID. Imported or later
// phone-matched links lack this provenance. Never infer access from phone.
export const verifiedPosContact = `
    SELECT c.pos_contact_id
    FROM customers c
    JOIN mobile_customers mc ON mc.tenant_id=c.tenant_id AND mc.id=c.id
    JOIN contacts ct ON ct.tenant_id=c.tenant_id AND ct.id=c.pos_contact_id
    WHERE c.tenant_id=$1 AND c.id=$2 AND mc.is_verified IS TRUE
      AND c.created_from='POS' AND c.pos_contact_id=c.id
      AND ct.type IN ('Customer','Client')
      AND NOT EXISTS (
        SELECT 1 FROM customers other
        WHERE other.tenant_id=c.tenant_id AND other.pos_contact_id=c.pos_contact_id AND other.id<>c.id
      )`;
