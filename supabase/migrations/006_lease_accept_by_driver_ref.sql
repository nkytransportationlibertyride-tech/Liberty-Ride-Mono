-- =====================================================================
-- Migration 006 — Liberty Ride : acceptation / refus de bail par
-- driver_ref (sans Telegram).
-- ---------------------------------------------------------------------
-- Contexte : Telegram est exclu depuis le 2026-10-29 (AGENTS.md) et
-- la colonne drivers.telegram_user_id n'est qu'un code numérique
-- hérité — sa valeur est le numéro de téléphone en chiffres (voir
-- supabase/README.md). Les RPC historiques
-- confirm/reject_driver_lease_by_token exigent ce code et le BFF
-- refuse tout chauffeur dont le code est NULL : un chauffeur créé
-- hors BFF ne peut donc pas accepter un bail. Les deux RPC ci-dessous
-- autorisent par driver_ref + fencing token, avec la même propriété
-- de sécurité : le jeton prouve la version du bail, le driver_ref
-- prouve que l'appelant est le chauffeur assigné au bail (vérifié
-- contre bookings.assigned_driver_ref). Les anciennes RPC restent en
-- place (aucun appelant existant n'est cassé) ; le BFF bascule sur
-- les nouvelles. L'acteur consigné dans les reçus reste dérivé de
-- l'identité vérifiée ('driver:<driver_ref>').
-- Idempotente : CREATE OR REPLACE + GRANT, ré-exécutable sans effet.
-- Réversible : REVOKE EXECUTE ... ; DROP FUNCTION ... ; le BFF doit
-- alors revenir aux RPC _by_token (commit inverse).
-- Aucune donnée modifiée, aucune table touchée, aucun secret ici.
-- =====================================================================

-- Vérification d'identité par driver_ref (interne, comme
-- fn_authorize_driver_callback) : l'appelant DOIT être le chauffeur
-- assigné au bail. Retourne (booking_id, actor) ou lève
-- CALLBACK_NOT_AUTHORIZED.
CREATE OR REPLACE FUNCTION fn_authorize_driver_by_ref(
    p_fencing_token UUID,
    p_driver_ref    TEXT
)
RETURNS TABLE (booking_id UUID, actor TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_booking  UUID;
    v_assigned TEXT;
BEGIN
    SELECT b.id, b.assigned_driver_ref
      INTO v_booking, v_assigned
      FROM bookings AS b
     WHERE b.current_fencing_token = p_fencing_token;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'no booking for fencing token %', p_fencing_token;
    END IF;

    IF v_assigned IS NULL OR v_assigned <> p_driver_ref THEN
        RAISE EXCEPTION
            'CALLBACK_NOT_AUTHORIZED: driver ref % is not the assigned driver for this lease',
            p_driver_ref;
    END IF;

    RETURN QUERY SELECT v_booking, 'driver:' || p_driver_ref;
END;
$$;

CREATE OR REPLACE FUNCTION confirm_driver_lease_by_ref(
    p_fencing_token UUID,
    p_driver_ref    TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_booking UUID;
    v_actor   TEXT;
BEGIN
    SELECT booking_id, actor INTO v_booking, v_actor
      FROM fn_authorize_driver_by_ref(p_fencing_token, p_driver_ref);

    PERFORM confirm_driver_lease_r10(v_booking, p_fencing_token, v_actor);

    RETURN resolve_booking_by_token(p_fencing_token);
END;
$$;

CREATE OR REPLACE FUNCTION reject_driver_lease_by_ref(
    p_fencing_token UUID,
    p_driver_ref    TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_booking UUID;
    v_actor   TEXT;
BEGIN
    SELECT booking_id, actor INTO v_booking, v_actor
      FROM fn_authorize_driver_by_ref(p_fencing_token, p_driver_ref);

    PERFORM reject_driver_lease(v_booking, p_fencing_token, v_actor);

    RETURN resolve_booking_by_token(p_fencing_token);
END;
$$;

-- La fonction d'autorisation interne n'est pas accordée (comme
-- fn_authorize_driver_callback) : seules les deux RPC publiques le
-- sont, comme confirm/reject_driver_lease_by_token en 003.
GRANT EXECUTE ON FUNCTION confirm_driver_lease_by_ref(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION reject_driver_lease_by_ref(uuid, text) TO service_role;
