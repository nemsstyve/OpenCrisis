export type BusinessEventName =
  | 'incidentCreated'
  | 'incidentStatusChanged'
  | 'timelineEventAdded'
  | 'logEntryAdded'
  | 'logEntryUpdated'
  | 'documentUploaded';

/**
 * Publication best-effort d'une notification
 * apres persistance de la donnee metier.
 *
 * Ce mecanisme protege le processus contre
 * les rejets de publication. Il ne garantit
 * pas la livraison durable de l'evenement.
 */
export async function publishBusinessEvent(
  event: BusinessEventName,
  publish: () => Promise<unknown>,
): Promise<boolean> {
  try {
    await publish();

    return true;
  } catch {
    // Ne jamais journaliser le payload,
    // les URL Redis ou les erreurs brutes.
    //
    // La famille evenementielle provient
    // exclusivement des producteurs internes.
    try {
      console.error(
        '[events] publication failed:',
        event,
      );
    } catch {
      // Une defaillance du journal ne doit
      // pas recreer un rejet non gere.
    }

    return false;
  }
}
