# Acemia - Backend API

Backend Node.js/Express pour l'application de chat Acemia avec traduction en temps réel, messages vocaux et notifications push.

## 🚀 Fonctionnalités

### ✅ Implémentées
- **Authentification sécurisée** (JWT, bcrypt)
- **Gestion des utilisateurs** (profils, langues préférées)
- **Messagerie en temps réel** (WebSocket avec Socket.IO)
- **Appels audio et vidéo Agora** (jetons RTC et signalisation authentifiée)
- **Traduction des messages** (Google Translate API / DeepL)
- **Stockage des fichiers** (AWS S3 ou local)
- **Base de données** (Postgres via Supabase)
- **API REST complète** avec documentation

### 🔄 En Cours
- Notifications push (Firebase Cloud Messaging)
- Analytics et monitoring

## 🏗️ Architecture

```
backend/
├── src/
│   ├── controllers/     # Contrôleurs API
│   ├── routes/         # Routes Express
│   ├── models/         # Tables Postgres (Supabase)
│   ├── middleware/     # Middleware Express
│   ├── services/       # Services métier
│   └── utils/          # Utilitaires
├── config/             # Configuration
├── uploads/           # Fichiers uploadés (local)
└── logs/              # Logs d'application
```

## 📦 Installation

### 1. Prérequis
- Node.js >= 18.0.0
- Supabase (Postgres)
- Clés API (Google Translate, DeepL, AWS, Firebase)

### 2. Installation des dépendances
```bash
cd backend
npm install
```

### 3. Configuration
```bash
# Copier le template d'environnement
cp .env.example .env

# Éditer le fichier .env avec vos configurations
nano .env
```

### 4. Démarrer le serveur
```bash
# Mode développement
npm run dev

# Mode production
npm start
```

## 🔧 Configuration

### Variables d'environnement requises
```env
# Serveur
PORT=3000
NODE_ENV=development
CORS_ORIGIN=http://localhost:8081

# Base de données
DATABASE_URL=postgres://...

# JWT
JWT_SECRET=votre_secret_jwt
JWT_EXPIRE=7d

# Agora (appels audio/vidéo)
AGORA_APP_ID=votre_app_id
AGORA_APP_CERTIFICATE=votre_app_certificate

# APIs de traduction
GOOGLE_TRANSLATE_API_KEY=votre_cle_google
DEEPL_API_KEY=votre_cle_deepl

# AWS S3 (optionnel)
AWS_ACCESS_KEY_ID=votre_access_key
AWS_SECRET_ACCESS_KEY=votre_secret_key
AWS_S3_BUCKET=votre_bucket
```

## 📡 API Endpoints

### Authentification
- `POST /api/auth/register` - Inscription
- `POST /api/auth/login` - Connexion
- `POST /api/auth/refresh` - Rafraîchir token
- `POST /api/auth/logout` - Déconnexion
- `POST /api/auth/forgot-password` - Mot de passe oublié
- `POST /api/auth/reset-password/:token` - Réinitialisation

### Utilisateurs
- `GET /api/users/profile` - Profil utilisateur
- `PUT /api/users/profile` - Mettre à jour le profil
- `GET /api/users/search` - Rechercher des utilisateurs

### Conversations
- `GET /api/chats` - Liste des conversations
- `POST /api/chats` - Créer une conversation
- `GET /api/chats/:id` - Détails d'une conversation
- `PUT /api/chats/:id` - Mettre à jour une conversation
- `DELETE /api/chats/:id` - Supprimer une conversation

### Appels audio et vidéo
- `POST /api/calls` - Créer un appel audio ou vidéo et obtenir un jeton Agora
- `POST /api/calls/:callId/token` - Obtenir un jeton Agora pour un appel actif auquel on participe
- `GET /api/calls/history` - Historique des appels de l'utilisateur authentifié
- La signalisation Socket.IO utilise `call:offer`, `call:ringing`, `call:accept`, `call:reject` et `call:hangup`.
- Les appels ne sont autorisés qu'entre membres d'une conversation privée sans blocage; l'application mobile doit être connectée pour recevoir la sonnerie.

### Messages
- `GET /api/messages/:chatId` - Messages d'une conversation
- `POST /api/messages` - Envoyer un message
- `POST /api/messages/schedule` - Programmer un message texte (date ISO 8601)
- `DELETE /api/messages/scheduled/:scheduledMessageId` - Annuler un message avant son envoi
- `PUT /api/messages/:id` - Éditer un message
- `DELETE /api/messages/:id` - Supprimer un message
- `POST /api/messages/:id/translate` - Traduire un message

Les messages programmés sont vérifiés chaque minute par le service d'automatisation, puis diffusés via l'événement Socket.IO `new_message`.

Les lectures sont suivies par utilisateur afin que les compteurs non lus et les badges push restent corrects dans les conversations de groupe. La migration `migration_message_read_receipts.sql` est exécutée au démarrage du backend.

### Téléchargement
- `POST /api/upload` - Télécharger un fichier
- `POST /api/upload/audio` - Télécharger un audio
- `POST /api/upload/image` - Télécharger une image
- `DELETE /api/upload/:fileUrl` - Supprimer un fichier

### Traduction
- `POST /api/translate` - Traduire un texte
- `GET /api/translate/languages` - Langues supportées

### Répertoire mondial des écoles
- `GET /api/school/directory/search?location=Kinshasa` - Rechercher les établissements scolaires OpenStreetMap autour d'une ville (session utilisateur requise)
- `POST /api/school/directory/proposals` - Proposer un établissement absent; nom, ville et pays sont obligatoires.
- `PUT /api/school/directory/proposals/:proposalId` - Accepter ou refuser une proposition (administrateur principal uniquement).
- `POST /api/school/directory/:schoolRef/claim` - Demander la réclamation d'une école avec coordonnées professionnelles et informations de vérification.
- `GET /api/school/directory/:schoolRef/claim-status` - Consulter le statut de sa propre demande.
- `PUT /api/school/directory/claims/:claimId` - Vérifier, puis accepter ou refuser une réclamation (administrateur principal uniquement).
- `POST /api/school/directory/:schoolRef/admissions` - Envoyer une candidature à une école partenaire vérifiée.
- `GET /api/school/admissions/mine` - Consulter ses candidatures, leur historique et le code scolaire après acceptation.
- `PUT /api/school/admissions/:applicationId/respond` - Répondre à une demande d’informations complémentaires.
- `GET /api/school/admissions/inbox` - Consulter les candidatures de son école (directeur uniquement).
- `PUT /api/school/admissions/:applicationId/decision` - Demander des informations, accepter ou refuser (directeur uniquement).
- `GET /api/school/admissions/notifications` et `PUT /api/school/admissions/notifications/:notificationId/read` - Consulter et marquer comme lues les notifications persistantes.
- Les résultats sont limités à environ 12 km et mis en cache côté serveur; la couverture dépend des données OSM locales.
- Les résultats OSM sont synchronisés dans `schools`; les propositions acceptées sont ajoutées au répertoire et réapparaissent dans les recherches de leur ville.
- Les nouvelles écoles proposées génèrent une notification Admin persistante avec les actions d’approbation et de refus.
- La migration `scripts/migration_school_directory.sql` est exécutée au démarrage du backend.
- Une réclamation acceptée associe l'école au compte demandeur et active son espace École existant; la vérification d'identité et du mandat reste une étape humaine obligatoire.
- Les candidatures sont séparées des demandes de création d'école, réservées aux écoles partenaires réclamées et vérifiées, et leur accès est limité au candidat et au directeur de l'établissement.
- L'historique des échanges et les notifications de candidature sont conservés. Une acceptation rattache le profil existant et crée un code d'accès scolaire; les pièces jointes et paiements ne sont pas inclus.
- Les données proviennent de Nominatim et de l'instance publique Overpass; configurez `OSM_CONTACT_EMAIL` pour identifier l'application auprès de Nominatim.
- Respectez l'attribution OpenStreetMap et gardez à l'esprit que les services publics sont soumis à une politique d'usage raisonnable et ne garantissent pas de disponibilité.

### Santé
- `GET /api/health` - Vérifier l'état du serveur
- `GET /api/docs` - Documentation API

## 💬 Socket.IO Events

### Événements clients
- `authenticate` - Authentification
- `join_chat` - Rejoindre une conversation
- `leave_chat` - Quitter une conversation
- `send_message` - Envoyer un message
- `mark_as_read` - Marquer comme lu
- `typing` - Indicateur de frappe
- `update_status` - Mettre à jour le statut

### Événements serveur
- `new_message` - Nouveau message
- `message_read` - Message lu
- `message_delivered` - Message délivré
- `user_status_changed` - Changement de statut
- `user_typing` - Utilisateur en train d'écrire
- `push_notification` - Notification push

## 🗄️ Modèles de données

### User
```javascript
{
  name: String,
  email: String,
  password: String,
  avatar: String,
  language: String,
  status: String,
  lastSeen: Date
}
```

### Chat
```javascript
{
  participants: [User],
  type: String, // 'private' ou 'group'
  lastMessage: Message,
  lastActivity: Date
}
```

### Message
```javascript
{
  chat: Chat,
  sender: User,
  type: String, // 'text', 'audio', 'image', 'video', 'file'
  content: String,
  audioUrl: String,
  mediaUrl: String,
  translatedContent: Map,
  readBy: [User],
  reactions: [Reaction]
}
```

## 🔒 Sécurité

- **JWT Authentication** avec tokens d'accès et de rafraîchissement
- **Password hashing** avec bcrypt
- **CORS** configuré
- **Helmet** pour les headers de sécurité
- **Rate limiting** pour prévenir les attaques
- **Input validation** avec Joi
- **Error handling** centralisé

## 📊 Base de données

### Postgres (Supabase) Tables
- `profiles` - Profils Utilisateurs
- `chats` - Conversations
- `chat_participants` - Participants aux conversations
- `messages` - Messages

### Indexes
- Index sur les champs fréquemment recherchés
- Index textuels pour la recherche
- Index composés pour les requêtes complexes

## 🚀 Déploiement

### 1. Préparation
```bash
# Installer les dépendances de production
npm install --production

# Build (si nécessaire)
npm run build
```

### 2. Variables d'environnement
Configurer toutes les variables d'environnement requises pour la production.

### 3. Process Manager (PM2)
```bash
# Installer PM2
npm install -g pm2

# Démarrer l'application
pm2 start src/server.js --name meetme-backend

# Monitoring
pm2 monit
pm2 logs
```

### 4. Reverse Proxy (Nginx)
```nginx
server {
    listen 80;
    server_name api.meetme.com;

    location / {
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_cache_bypass $http_upgrade;
    }
}
```

## 🧪 Tests

```bash
# Lancer les tests
npm test

# Tests avec couverture
npm test -- --coverage

# Tests en watch mode
npm test -- --watch
```

## 📈 Monitoring

### Logs
- Winston pour le logging structuré
- Logs en JSON en production
- Rotation automatique des fichiers

### Métriques
- Endpoint `/api/health` pour la santé
- Métriques de performance
- Monitoring des erreurs

## 🔧 Développement

### Code Style
```bash
# Vérifier le style de code
npm run lint

# Corriger automatiquement
npm run lint -- --fix
```

### Structure des commits
- `feat:` Nouvelles fonctionnalités
- `fix:` Corrections de bugs
- `docs:` Documentation
- `style:` Formatage
- `refactor:` Refactorisation
- `test:` Tests
- `chore:` Tâches de maintenance

## 🤝 Contribution

1. Fork le projet
2. Créer une branche (`git checkout -b feature/AmazingFeature`)
3. Commit les changements (`git commit -m 'Add AmazingFeature'`)
4. Push vers la branche (`git push origin feature/AmazingFeature`)
5. Ouvrir une Pull Request

## 📄 Licence

MIT License - voir le fichier LICENSE pour plus de détails.

## 🆘 Support

Pour le support, ouvrez une issue sur le repository ou contactez l'équipe de développement.

## 📞 Contact

Équipe Acemia - contact@meetme.com

---

**Note:** Ce backend est conçu pour fonctionner avec le frontend React Native/Expo Acemia. Assurez-vous que les deux projets sont correctement configurés et communiquent entre eux.

# Meet-me-Backend
