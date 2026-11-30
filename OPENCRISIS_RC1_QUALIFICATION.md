# OpenCrisis RC1 - Deteris R2D

Date : 30 novembre 2026.

Statut : candidat qualifie en laboratoire,
non deploye en production commerciale.

## Qualification acquise

- FINAL-A3 : 99/99.
- FINAL-B2 : cache HTTP 4/4.
- FINAL-B4 : securite integree 20/20.
- Prisma : 21 migrations appliquees.
- EventOutbox transactionnel.
- Authentification MFA reelle.
- Revocation dynamique RBAC et sessions.
- PostgreSQL TLS avec validation du certificat.
- Redis TLS avec deux identites ACL distinctes.
- Reverse proxy HTTPS/WSS.
- Cookie Secure, HttpOnly et SameSite Strict.
- Backend UID 1000, frontend UID 101.
- Permissions runtime et migrations durcies.

Les campagnes historiques contiennent des rejeux.
Ne pas additionner leurs totaux comme tests distincts.

## Images RC1

Backend :
sha256:66e808b0d1885672e5689198f2ef8d76ff45bc7d565d2164dbd47559229c6f24

Frontend :
sha256:f93fd486af5764665ca038f130d4727fdf7b177452b073d4b8b76ef18ca50d2b

## Deploiement

docker-compose.rc1.yml est un candidat separe.
Sa syntaxe est validee, pas son execution complete.

Provisionner hors Git :

- postgres.env avec identifiants dedies ;
- backend.env avec DATABASE_URL TLS strict ;
- REDIS_PUBLISHER_URL et REDIS_SUBSCRIBER_URL rediss ;
- aucun REDIS_URL historique en production ;
- JWT_SECRET, JWT_REFRESH_SECRET et TOTP_ENCRYPTION_KEY ;
- CORS_ORIGIN correspondant au domaine officiel ;
- certificats avec SAN compatibles ;
- cles privees protegees et renouvelables ;
- regles PostgreSQL hostssl et rejet hostnossl ;
- ACL Redis distinctes ;
- autorite de certification client.

Ne pas publier PostgreSQL, Redis ou backend directement.

Le proxy communique avec les applications en HTTP
sur un reseau interne. Pas de garantie mTLS globale.

## Conditions restantes avant production commerciale

- Qualification dynamique du Compose RC1.
- Revocation de la preuve MFA en cours de session.
- Matrice adversariale WSS complete.
- Reconnexion automatique et retour onglet Apollo.
- Qualification navigateur des autres cellules.
- Notifications manquees Timeline et Bibliotheque.
- Qualification ClamAV reel.
- Sauvegarde et restauration des donnees.
- Gestion et rotation des secrets et certificats.
- Revue Git et autorisation de deploiement.

Le reseau interne devra etre adapte et controle
pour les connecteurs externes Deteris-R2D.

## Backlog optimisation

- Decoupage du bundle JavaScript.
- Mesures de charge et debit Outbox.
- Reduction du payload Redis aux references minimales.
- Retention, supervision et procedures de rejeu.

## Decision de perimetre

RC1 constitue la reference candidate
pour reprendre les integrations Deteris-R2D.

Aucune certification de securite exhaustive.
Aucun deploiement commercial autorise par ce document.
