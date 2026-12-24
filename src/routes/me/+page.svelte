<script lang="ts">
  import { untrack } from 'svelte';
  import { user, signOut } from '$lib/firebase/auth.ts';
  import { ADMIN_UID } from '$lib/admin-uid.ts';
  import { page } from '$app/state';
  import ReadingHeatmap from '$lib/components/ReadingHeatmap.svelte';
  import SuperlativesRow from '$lib/components/SuperlativesRow.svelte';
  import SpeedSection from '$lib/components/SpeedSection.svelte';
  import ClockSection from '$lib/components/ClockSection.svelte';
  import CadenceSection from '$lib/components/CadenceSection.svelte';
  import ProgressSection from '$lib/components/ProgressSection.svelte';
  import AuthorLeaderboardSection from '$lib/components/AuthorLeaderboardSection.svelte';
  import ProfileLinks from '$lib/components/ProfileLinks.svelte';
  import StatCard from '$lib/components/StatCard.svelte';
  import StatGrid from '$lib/components/StatGrid.svelte';
  import { Database, type BookSharingSettings, type ListenerState } from '$lib/firebase/db.ts';
  import { addError } from '$lib/stores/errors.ts';
  import { formatTime, formatDateRange, formatMonthYear } from '$lib/utils/format.ts';
  import { countIsbnProblems } from '$lib/utils/metadataHealth.ts';
  import { selectableAuthors } from '$lib/utils/authors.ts';
  import { analyticsBooksOf, momentumOn, publishedRecords, sessionsOfBooks, statisticsDate } from '$lib/utils/profilePayload.ts';
  import { booksInReadingTime, inReadingZone, sessionsInReadingTime, type ReadingZone } from '$lib/utils/readingZones.ts';
  import { holdProfilePublishing, markProfileStale } from '$lib/utils/profileStale.ts';
  import {
    computeStats,
    computeBooksByYear,
    aggregateSessionsByDay,
    buildProfilePayload,
    profileEditPayload,
    profileInputsConfirmed,
    profilePayloadKey,
    profileSyncStep,
    USERNAME_PATTERN,
  } from '$lib/utils/stats.ts';
  import {
    buildBookTimelines,
    computeSuperlatives,
    monthlyAggregates,
  } from '$lib/utils/sessions.ts';
  import { speedEditionIds } from '$lib/utils/wordSpeed.ts';
  import { wordEstimatesFor } from '$lib/firebase/wordEstimates.svelte.ts';
  import { LINK_TYPES, MAX_PROFILE_LINKS } from '$lib/utils/links.ts';
  import { acceptReportedWrite } from '$lib/utils/offlineWrite.ts';
  import {
    changedNames, defaultProfileSlug, followServerProfile, profileFormOf, profileNameInput, profileSlugInput, settleSavedField, type ProfileEdits, type ProfileForm,
  } from '$lib/firebase/profileWrites.ts';
  import { FirebaseError } from 'firebase/app';
  import type { Author } from '$lib/interfaces/author.ts';
  import type { Book } from '$lib/interfaces/book.ts';
  import type {
    Profile,
    ProfileDiscovery,
    ProfileLink,
    ProfileLinkType,
    ProfilePayload,
  } from '$lib/interfaces/profile.ts';
  import type { BookUpdate } from '$lib/interfaces/reading.ts';
  import type { UserDocument } from '$lib/firebase/decoders.ts';

  async function handleSignOut() {
    // signOut ends with a clean reload onto the front page (SEC-004:
    // the local Firestore mirror is dropped), so no goto here.
    await signOut();
  }

  let settingsOpen = $state(typeof window !== "undefined" && window.location.hash === "#time-tracking");
  let settingsMounted = $state(typeof window !== "undefined" && window.location.hash === "#time-tracking");
  let appleButtonModule: Promise<typeof import('$lib/components/AppleButton.svelte') | null> | undefined = $state();
  let timeTrackingModule: Promise<typeof import('$lib/components/TimeTrackingSettings.svelte') | null> | undefined = $state();
  $effect(() => {
    if (!settingsOpen) return;
    settingsMounted = true;
    untrack(() => {
      appleButtonModule ??= import('$lib/components/AppleButton.svelte').catch((error: unknown) => {
        console.error('Could not load AppleButton', error);
        appleButtonModule = undefined;
        addError('Could not load Apple Sign-In controls. Reopen Settings to retry.');
        return null;
      });
      timeTrackingModule ??= import('$lib/components/TimeTrackingSettings.svelte').catch((error: unknown) => {
        console.error('Could not load TimeTrackingSettings', error);
        timeTrackingModule = undefined;
        addError('Could not load time tracking settings. Reopen Settings to retry.');
        return null;
      });
    });
  });

  // Refreshed auth objects for the same account must not restart page-owned
  // queries, especially the full reading history.
  const userId = $derived($user?.uid);

  // Get all books for statistics; undefined until the first snapshot (the
  // profile sync below must not run against the pre-snapshot empty list).
  let allBooks = $state<Book[] | undefined>(undefined);
  $effect(() => {
    if (userId) {
      const booksStore = Database.getAllBooks(userId);
      const unsubscribe = booksStore.subscribe((books) => {
        allBooks = books;
      });
      return unsubscribe;
    }
  });

  // Author docs, for analytics identity and the management-card count.
  let authorList = $state<Author[] | undefined>(undefined);
  $effect(() => {
    if (userId) {
      const authorsStore = Database.getAuthors();
      const unsubscribe = authorsStore.subscribe((data) => (authorList = data));
      return unsubscribe;
    }
  });

  // Which clock each reading day is read on (utils/readingZones.ts);
  // undefined until the first snapshot, like the library itself.
  let readingZones = $state<ReadingZone[] | undefined>(undefined);
  $effect(() => {
    if (userId) return Database.getReadingZones(userId).subscribe((zones) => (readingZones = zones));
  });
  const zones = $derived(readingZones ?? []);

  // Books with a total authorIds array (analyticsBooksOf), and the same
  // with their dates on the reading clock: every statistic below reads a
  // finish by its day. What measures elapsed time (the dusty shelf, the
  // finish projections) reads the books as they are.
  const libraryBooks = $derived(analyticsBooksOf(allBooks ?? [], authorList));
  const analyticsBooks = $derived(booksInReadingTime(libraryBooks, zones));

  // Word Counter estimates for the editions of timed books.
  const wordEstimates = wordEstimatesFor(() => speedEditionIds(analyticsBooks));

  // All update docs ('reading' sessions plus page-only 'update'
  // corrections), for the heatmap, the published profile, and the session
  // analytics; undefined until the first snapshot (same loading sentinel
  // as allBooks, and for the same reason).
  let allSessions = $state<BookUpdate[] | undefined>(undefined);
  $effect(() => {
    if (userId) {
      const sessionsStore = Database.getAllReadingSessions(userId);
      const unsubscribe = sessionsStore.subscribe((sessions) => {
        allSessions = sessions;
      });
      return unsubscribe;
    }
  });
  // What the statistics read: a deleted book's sessions are left out at
  // once, before the server removes them (sessionsOfBooks).
  const librarySessions = $derived(sessionsOfBooks(allSessions ?? [], allBooks ?? []));
  // The same sessions on the reading clock, for everything that reads a
  // session by its day, weekday, hour or month. Momentum measures elapsed
  // time and reads them as they are.
  const readingSessions = $derived(sessionsInReadingTime(librarySessions, zones));
  // aggregateSessionsByDay filters to reading-only itself, so the heatmap
  // and published day totals ignore the page-only 'update' docs the
  // widened listener now carries.
  const sessionDays = $derived(aggregateSessionsByDay(readingSessions));

  // Finish dates come from each book's own finishedAt stamp (finishedDateOf
  // in utils/stats.ts), never from its sessions. timelines and months are
  // computed once here and passed to the sections — each is a full pass
  // over ~3.5k session docs.
  const timelines = $derived(buildBookTimelines(readingSessions));
  // The same on the instants as they are, for what measures elapsed time.
  const elapsedTimelines = $derived(buildBookTimelines(librarySessions));
  const months = $derived(monthlyAggregates(readingSessions));
  // Computed once here: the records tiles and the published profile both
  // read them.
  const momentum = $derived(momentumOn(librarySessions, zones, new Date()));
  const superlatives = $derived(computeSuperlatives(readingSessions, analyticsBooks, timelines));
  const profileRecords = $derived(publishedRecords(momentum, superlatives));

  // Books whose metadata cannot be filled in without a human: no ISBN, or
  // one that fails its check digit. The /isbns page repairs them.
  let isbnProblems = $derived(countIsbnProblems(allBooks ?? []));

  // The author catalog is shared, so its size is not a personal statistic:
  // count the authors this reader's own books reference. Ids no selectable
  // author row backs (dangling or retired) are left out, as on /authors.
  const referencedAuthors = $derived.by(() => {
    const selectable = new Set(selectableAuthors(authorList ?? []).map((author) => author.id));
    const referenced = new Set<string>();
    for (const book of analyticsBooks) {
      for (const id of book.authorIds) if (selectable.has(id)) referenced.add(id);
    }
    return referenced.size;
  });

  // User document (for the Toggl connection status)
  let userDoc = $state<UserDocument | null | undefined>(undefined);
  $effect(() => {
    if (userId) {
      const userStore = Database.getUser(userId);
      const unsubscribe = userStore.subscribe((data) => {
        userDoc = data;
      });
      return unsubscribe;
    }
  });

  // Statistics (shared with the public-profile payload, see utils/stats.ts)
  const stats = $derived(computeStats(analyticsBooks, statisticsDate(zones, new Date())));
  const booksByYear = $derived(computeBooksByYear(analyticsBooks));

  // Extract username from email
  const username = $derived(($user?.email ?? '').split('@')[0]);

  // Public profile: undefined → loading, null → none enabled.
  let myProfile = $state<Profile | null | undefined>(undefined);
  $effect(() => {
    if (userId) {
      const profileStore = Database.getMyProfile(userId);
      const unsubscribe = profileStore.subscribe((data) => (myProfile = data));
      return unsubscribe;
    }
  });

  // Sharing is on by default; this owner-scoped document records an opt-out
  // and the reader's time zone. It stays outside profiles so the
  // full-document profile sync below cannot erase a newer choice made by
  // another client. An account with no document yet gets one, enabled,
  // carrying this browser's time zone so its reading days are bucketed
  // correctly; until then the backend uses UTC.
  let bookSharing = $state<BookSharingSettings | null | undefined>(undefined);
  let bookSharingSeeded = false;
  $effect(() => {
    const uid = userId;
    if (!uid || !settingsMounted) {
      bookSharing = undefined;
      return;
    }
    const sharingStore = Database.getBookSharingSettings(uid);
    return sharingStore.subscribe((data) => {
      bookSharing = data;
      if (data === null && !bookSharingSeeded) {
        bookSharingSeeded = true;
        void Database.setBookSharing({
          userId: uid, enabled: true, timeZone: browserTimeZone(), existing: false,
        }).catch((error: unknown) => { profileError = errorMessage(error); });
      }
    });
  });
  const bookSharingOn = $derived(bookSharing === null || bookSharing?.enabled === true);

  function browserTimeZone(): string {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!timeZone) throw new Error('Your browser did not report a reading timezone.');
    return timeZone;
  }

  // Search discovery is a separate marker so old cached clients cannot
  // overwrite it during their full profile-stat sync. Only the owner reads
  // this document; public enumeration happens through the server sitemap.
  let profileDiscovery = $state<ProfileDiscovery | null | undefined>(undefined);
  $effect(() => {
    const profile = myProfile;
    if (!settingsMounted) {
      profileDiscovery = undefined;
      return;
    }
    if (!profile) {
      profileDiscovery = profile === null ? null : undefined;
      return;
    }
    profileDiscovery = undefined;
    const discoveryStore = Database.getProfileDiscovery(profile.username);
    return discoveryStore.subscribe((data) => (profileDiscovery = data));
  });
  const profileDiscoverable = $derived(profileDiscovery !== null && profileDiscovery !== undefined);
  const readingClock = $derived(() => inReadingZone(new Date(), zones));
  const activeSelectableAuthors = $derived(selectableAuthors(authorList ?? []));

  // Profile-edit form. Seeded from the loaded profile exactly once: the
  // stat-sync effect below rewrites the doc while the page is open, and
  // reseeding on every listener echo would stomp in-progress typing. With
  // no profile yet, the slug defaults to the email prefix (sanitized to
  // the slug charset) so there's always something sensible to start from.
  let profileGivenName = $state('');
  let profileFamilyName = $state('');
  let profileSlug = $state('');
  let profileFormSeeded = $state(false);
  // The last profile snapshot the form saw, as an untouched form shows it
  // (profileFormOf). A later snapshot moves each field the user has not
  // edited (followServerProfile), so the form shows what the server has:
  // another device's new names or slug, or the profile itself when the
  // form was seeded from a cached "no profile". A save then writes the
  // names that differ from the latest snapshot and renames only when the
  // slug differs from it (saveProfile), so it cannot write back a name or
  // slug another device changed, and a name the user typed back is written.
  let profileServerForm: ProfileForm = { givenName: '', familyName: '', slug: '' };
  $effect(() => {
    const profile = myProfile;
    if (profile === undefined || !$user) return;
    untrack(() => {
      if (!profileFormSeeded) {
        const seeded = profileFormOf(profile, defaultProfileSlug(username));
        profileGivenName = seeded.givenName;
        profileFamilyName = seeded.familyName;
        profileSlug = seeded.slug;
        profileServerForm = seeded;
        profileFormSeeded = true;
        return;
      }
      const next = followServerProfile(
        { givenName: profileGivenName, familyName: profileFamilyName, slug: profileSlug },
        profileServerForm,
        profile,
        defaultProfileSlug(username),
      );
      profileGivenName = next.form.givenName;
      profileFamilyName = next.form.familyName;
      profileSlug = next.form.slug;
      profileServerForm = next.previous;
    });
  });

  let profileError = $state('');
  let profileSaved = $state(false);
  let savingProfile = $state(false);
  let linkCopied = $state(false);

  const profileUrl = $derived(myProfile ? `${page.url.origin}/profiles/${myProfile.username}` : '');

  async function saveProfile() {
    const currentUser = $user;
    const books = analyticsBooks;
    if (
      currentUser === null || currentUser === undefined ||
      allBooks === undefined || allSessions === undefined || authorList === undefined || readingZones === undefined
    ) {
      throw new Error('Profile saving requires an authenticated user and loaded library data.');
    }
    const typedSlug = profileSlug, typedGiven = profileGivenName, typedFamily = profileFamilyName;
    const chosenSlug = profileSlugInput(typedSlug);
    const chosenGiven = profileNameInput(typedGiven);
    const chosenFamily = profileNameInput(typedFamily);
    if (!USERNAME_PATTERN.test(chosenSlug)) {
      profileError = 'Profile slug: 3–30 characters, lowercase letters, numbers, and dashes.';
      return;
    }
    // "No profile" from a cache that may be behind is no proof there is
    // none: a create under a slug this account already holds (made on
    // another device) reads to the rules as an update of our own doc, and
    // would replace it, links, visibility and stats included.
    if (!myProfile && !profileInputsConfirmed([profileState])) {
      profileError = profileState === 'failed'
        ? 'Your profile could not be loaded. Reload the page and try again.'
        : 'Still checking with the server whether you already have a profile. Try again in a moment.';
      return;
    }
    savingProfile = true;
    profileError = '';
    profileSaved = false;
    const names = { givenName: chosenGiven, familyName: chosenFamily };
    const editedNames = myProfile
      ? changedNames({ givenName: myProfile.givenName, familyName: myProfile.familyName }, names)
      : {};
    try {
      if (!myProfile) {
        // Born private: the page is only ever opened to the world by the
        // explicit visibility checkbox below.
        await Database.createProfile({
          userId: currentUser.uid, username: chosenSlug, ...names, links: [],
          isPublic: false, ...statisticsOf(books),
        });
      } else if (chosenSlug === myProfile.username) {
        await Database.updateProfile({
          userId: currentUser.uid, username: chosenSlug, edits: editedNames,
          payload: editPayload(books),
        });
      } else {
        await Database.renameProfile({
          userId: currentUser.uid, oldUsername: myProfile.username, newUsername: chosenSlug,
          edits: editedNames,
          payload: editPayload(books),
        });
      }
      profileGivenName = settleSavedField(profileGivenName, typedGiven, chosenGiven);
      profileFamilyName = settleSavedField(profileFamilyName, typedFamily, chosenFamily);
      profileSlug = settleSavedField(profileSlug, typedSlug, chosenSlug);
      profileSaved = true;
      setTimeout(() => (profileSaved = false), 2000);
    } catch (error) {
      // The rules turn "slug taken" into permission-denied (create on an
      // existing doc evaluates as an update of someone else's doc); a
      // reserved name lands there too. So does an unverified account —
      // publishing needs email_verified — which must not be reported as a
      // taken name.
      profileError = errorCode(error) !== 'permission-denied'
        ? errorMessage(error)
        : currentUser.emailVerified
          ? `"${chosenSlug}" is not available.`
          : 'Publishing a profile needs a verified email address. Use the link in the verification email (the banner at the top can send one), then try again.';
    } finally {
      savingProfile = false;
    }
  }

  async function deleteProfile() {
    const currentUser = $user;
    if (currentUser === null || currentUser === undefined || !myProfile) {
      throw new Error('Profile deletion requires an authenticated user and loaded profile.');
    }
    if (!confirm('Delete your public profile? Copies already cached can stay visible for up to 10 minutes, and search engines may take up to an hour to notice.')) return;
    savingProfile = true;
    profileError = '';
    try {
      await Database.deleteProfile({
        userId: currentUser.uid,
        username: myProfile.username,
      });
    } catch (error) {
      profileError = errorMessage(error);
    } finally {
      savingProfile = false;
    }
  }

  // The published statistics, dated like the publisher's
  // (libraryProfilePayload): as of the end of the reading day.
  function statisticsOf(books: typeof analyticsBooks): ProfilePayload {
    return buildProfilePayload(books, sessionDays, profileRecords, statisticsDate(zones, new Date()));
  }

  // The stats an explicit edit of an existing profile writes: fresh from
  // server-confirmed inputs, else none, leaving the server's stats alone
  // (profileEditPayload).
  function editPayload(books: typeof analyticsBooks): ProfilePayload | null {
    return profileEditPayload(syncInputsConfirmed, () => statisticsOf(books));
  }

  // An update of the current profile writing only what an immediate-write
  // control (visibility checkbox, handle removal) changes, plus its stats
  // when the inputs are confirmed (editPayload); with no edits, the stats
  // sync alone.
  function persistProfile(edits: ProfileEdits = {}, removeDiscovery = false) {
    const currentUser = $user;
    const books = analyticsBooks;
    if (
      currentUser === null || currentUser === undefined || !myProfile ||
      allBooks === undefined || allSessions === undefined || authorList === undefined || readingZones === undefined
    ) {
      throw new Error('Profile persistence requires an authenticated user, profile, and loaded library data.');
    }
    return Database.updateProfile({
      userId: currentUser.uid,
      username: myProfile.username,
      edits,
      removeDiscovery,
      payload: editPayload(books),
    });
  }

  async function persistProfileWithFeedback(
    edits: ProfileEdits = {},
    removeDiscovery = false,
  ): Promise<boolean> {
    profileError = '';
    try {
      await persistProfile(edits, removeDiscovery);
      return true;
    } catch (error) {
      profileError = errorMessage(error);
      return false;
    }
  }

  async function setProfileVisibility(input: HTMLInputElement) {
    const saved = await persistProfileWithFeedback({ isPublic: input.checked }, !input.checked);
    if (!saved) input.checked = myProfile?.public ?? false;
  }

  async function setProfileDiscovery(input: HTMLInputElement) {
    const currentUser = $user;
    const profile = myProfile;
    if (currentUser === null || currentUser === undefined || !profile) {
      throw new Error('Search discovery requires an authenticated user and loaded profile.');
    }
    profileError = '';
    try {
      if (input.checked) {
        await Database.enableProfileDiscovery({
          userId: currentUser.uid,
          username: profile.username,
        });
      } else {
        await Database.disableProfileDiscovery({
          userId: currentUser.uid,
          username: profile.username,
        });
      }
    } catch (error) {
      profileError = errorMessage(error);
      input.checked = profileDiscoverable;
    }
  }

  let bookSharingPending = $state(false);

  async function setBookSharing(input: HTMLInputElement) {
    const currentUser = $user;
    if (currentUser === null || currentUser === undefined || bookSharing === undefined) {
      throw new Error('Book sharing requires an authenticated user and a loaded setting.');
    }
    bookSharingPending = true;
    sharingError = '';
    try {
      await Database.setBookSharing({
        userId: currentUser.uid,
        enabled: input.checked,
        timeZone: browserTimeZone(),
        existing: bookSharing !== null,
      });
    } catch (error) {
      sharingError = errorMessage(error);
      input.checked = bookSharingOn;
    } finally {
      bookSharingPending = false;
    }
  }
  let sharingError = $state('');

  // Handle editor: the plus opens the picker, choosing a platform reveals
  // the value field, Add writes immediately (like the visibility checkbox).
  let linkPickerOpen = $state(false);
  let newLinkType = $state<ProfileLinkType | ''>('');
  let newLinkLabel = $state('');
  let newLinkValue = $state('');
  let linkWrite = $state({ accepted: false });

  function openLinkPicker() {
    linkWrite.accepted = false;
    linkPickerOpen = true;
  }

  function closeLinkPicker() {
    linkPickerOpen = false;
    newLinkType = '';
    newLinkLabel = '';
    newLinkValue = '';
  }

  function addLink() {
    const value = newLinkValue.trim().slice(0, 200);
    if (!value || newLinkType === '') return;
    const link: ProfileLink = { type: newLinkType, value };
    if (newLinkType === 'other' && newLinkLabel.trim()) {
      link.label = newLinkLabel.trim().slice(0, 50);
    }
    if (!myProfile) throw new Error('A loaded profile is required to add a link.');
    const profile = myProfile;
    const links = [...profile.links, link];
    profileError = '';
    void acceptReportedWrite(
      linkWrite,
      () => Database.addProfileLink({
        userId: profile.uid,
        username: profile.username,
        link,
      }),
      () => {
        // arrayUnion preserves links added concurrently by another client.
        // Keep this optimistic copy too, so another offline link edit does
        // not wait for the local listener echo before building on this one.
        myProfile = { ...profile, links };
        closeLinkPicker();
      },
      (error) => {
        profileError = errorMessage(error);
      },
    );
  }

  async function removeLink(index: number) {
    if (!myProfile) throw new Error('A loaded profile is required to remove a link.');
    await persistProfileWithFeedback({ removeLink: myProfile.links[index] });
  }

  async function copyProfileLink() {
    await navigator.clipboard.writeText(profileUrl);
    linkCopied = true;
    setTimeout(() => (linkCopied = false), 2000);
  }

  function errorCode(error: unknown): string {
    return error instanceof FirebaseError ? error.code : '';
  }

  function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  // Snapshot state of every listener the published doc is built from: the
  // books, the sessions and the author catalog feed the stats, and the
  // profile itself supplies names, links and visibility.
  let booksState = $state<ListenerState>(undefined);
  let sessionsState = $state<ListenerState>(undefined);
  let authorsState = $state<ListenerState>(undefined);
  let profileState = $state<ListenerState>(undefined);
  $effect(() => {
    if (!userId) return;
    return Database.getAllBooksState(userId).subscribe((state) => (booksState = state));
  });
  $effect(() => {
    if (!userId) return;
    return Database.getReadingHistoryState(userId).subscribe((state) => (sessionsState = state));
  });
  $effect(() => {
    if (!userId) return;
    return Database.getAuthorsState().subscribe((state) => (authorsState = state));
  });
  $effect(() => {
    if (!userId) return;
    return Database.getMyProfileState(userId).subscribe((state) => (profileState = state));
  });
  let zonesState = $state<ListenerState>(undefined);
  $effect(() => {
    if (!userId) return;
    return Database.getReadingZonesState(userId).subscribe((state) => (zonesState = state));
  });
  const syncInputsConfirmed = $derived(
    profileInputsConfirmed([booksState, sessionsState, authorsState, zonesState, profileState]),
  );

  // Keep the published doc in step with live stats: whenever this page's
  // statistics change and the public copy differs, overwrite it — but only
  // from server-confirmed inputs (profileInputsConfirmed), never from a
  // cache that may be behind the copy already published. The equality check
  // excludes updatedAt, so the listener echo of our own write reads as
  // clean and the effect settles instead of looping; and statistics that
  // have not changed since they were last in step are not written again,
  // so two open devices cannot overwrite each other (profileSyncStep).
  //
  // On every other page the publisher does this after each change
  // (utils/profilePublisher.ts); it stands back while this page is open.
  $effect(() => holdProfilePublishing());
  let settledPayload: string | null = null;
  $effect(() => {
    if (!userId || !syncInputsConfirmed) return;
    if (!myProfile || allBooks === undefined || allSessions === undefined || authorList === undefined || readingZones === undefined) return;
    const payload = statisticsOf(analyticsBooks);
    const step = profileSyncStep(myProfile, payload, settledPayload);
    settledPayload = step.settled;
    if (!step.write) return;
    const key = profilePayloadKey(payload);
    const uid = userId;
    void persistProfileWithFeedback().then((saved) => {
      if (saved) settledPayload = key;
      // A refused write is not tried again from here: its own echo already
      // read as in step. The mark hands it to the publisher, which tries
      // once this page closes, and at the next launch.
      else markProfileStale(uid);
    });
  });
</script>

<style lang="scss">
  .profile-container {
    max-width: 1200px;
    margin: 0 auto;
    padding: 2rem;
    text-align: left;
  }

  .profile-header {
    text-align: center;
    padding: 2rem;
    background: white;
    border-radius: 5px;
    margin-bottom: 2rem;
    box-shadow: 0 4px 8px 0 rgba(0, 0, 0, 0.2), 0 6px 20px 0 rgba(0, 0, 0, 0.19);

    h1 {
      font-size: 2rem;
      margin: 0 0 0.5rem 0;
      color: #333;
      text-transform: capitalize;
    }

    .email {
      font-size: 1rem;
      color: #666;
    }
  }

  .actions {
    display: flex;
    gap: 1rem;
    justify-content: center;
    flex-wrap: wrap;
    margin-bottom: 2rem;

    button,
    a {
      display: inline-block;
      box-sizing: border-box;
      min-width: 200px;
      border: none;
      background: white;
      padding: 1rem 2rem;
      font-size: 1rem;
      font-weight: 600;
      line-height: normal;
      color: #333;
      text-align: center;
      text-decoration: none;
      box-shadow: 0 4px 8px 0 rgba(0, 0, 0, 0.2), 0 6px 20px 0 rgba(0, 0, 0, 0.19);
      border-radius: 5px;
      cursor: pointer;
      transition: transform 0.2s, box-shadow 0.2s;

      &:hover {
        transform: translateY(-2px);
        box-shadow: 0 6px 12px 0 rgba(0, 0, 0, 0.25), 0 8px 24px 0 rgba(0, 0, 0, 0.22);
      }
    }
  }

  // The <details> element itself is the card: the summary is its header
  // row and the sections expand inside the same box, so opening it grows
  // the card instead of conjuring disconnected boxes below it.
  .settings {
    background: white;
    border-radius: 5px;
    box-shadow: 0 4px 8px 0 rgba(0, 0, 0, 0.2), 0 6px 20px 0 rgba(0, 0, 0, 0.19);
    margin-bottom: 2rem;

    summary {
      padding: 1rem 2rem;
      font-size: 1rem;
      font-weight: 600;
      color: #333;
      cursor: pointer;
      user-select: none;
    }

    .settings-body {
      padding: 0 2rem 2rem;
    }
  }

  // Flat sections inside the settings card, divided by hairlines (the
  // first line separates the summary row from the body).
  .toggl-card {
    border-top: 1px solid #e0e0e0;
    padding: 1.5rem 0 2rem;

    &:last-child {
      padding-bottom: 0;
    }

    h2 {
      font-size: 1.5rem;
      color: #333;
      margin: 0 0 1rem 0;
    }


    form {
      display: flex;
      gap: 1rem;
      flex-wrap: wrap;

      input {
        flex: 1;
        min-width: 200px;
      }

      button {
        border: none;
        background: white;
        padding: 0.5rem 1.5rem;
        font-weight: 600;
        color: #333;
        box-shadow: 0 2px 4px 0 rgba(0, 0, 0, 0.2);
        border-radius: 5px;
        cursor: pointer;

        &:disabled {
          opacity: 0.5;
          cursor: default;
        }
      }
    }
  }

  .share-card {
    .profile-heading {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 1rem;
      margin-bottom: 0.4rem;

      h2 {
        margin: 0;
      }
    }

    .visibility-badge {
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      padding: 0.32rem 0.58rem;
      color: #4f5b56;
      font-size: 0.78rem;
      font-weight: 650;
      line-height: 1;
      background: #f1f3f2;
      border-radius: 999px;

      &::before {
        width: 7px;
        height: 7px;
        content: '';
        background: #8b9691;
        border-radius: 50%;
      }

      &.public {
        color: #176b42;
        background: #eaf7ef;

        &::before {
          background: #24925d;
        }
      }

      &.searchable {
        color: #1f5f78;
        background: #eaf5f9;

        &::before {
          background: #2d829f;
        }
      }
    }

    .profile-description {
      max-width: 720px;
      margin: 0 0 1.35rem;
      color: #666;
      font-size: 0.92rem;
      line-height: 1.5;
    }

    .profile-form {
      display: grid;
      grid-template-columns: 1fr 1fr minmax(180px, 1.2fr) auto;
      align-items: end;
      gap: 0.85rem;

      .field {
        display: flex;
        flex-direction: column;
        gap: 0.38rem;
        min-width: 0;
      }

      label {
        color: #555;
        font-size: 0.78rem;
        font-weight: 650;
      }

      input {
        width: 100%;
        min-width: 0;
      }
    }

    .primary-button,
    .secondary-button,
    .quiet-button,
    .danger-button {
      min-height: 40px;
      padding: 0.55rem 0.9rem;
      font-size: 0.88rem;
      font-weight: 650;
      line-height: 1.1;
      border-radius: 8px;
      box-shadow: none;
      cursor: pointer;
      transition: background 0.15s, border-color 0.15s, color 0.15s, box-shadow 0.15s;

      &:disabled {
        cursor: default;
        opacity: 0.5;
      }
    }

    .primary-button {
      color: #fff;
      background: #2f666b;
      border: 1px solid #2f666b;

      &:hover:not(:disabled) {
        background: #27575c;
        border-color: #27575c;
      }
    }

    .secondary-button,
    .quiet-button {
      color: #333;
      background: #fff;
      border: 1px solid #d8d8d8;

      &:hover:not(:disabled) {
        background: #f7f7f7;
        border-color: #bdbdbd;
      }
    }

    .quiet-button {
      border-color: transparent;
    }

    .danger-button {
      color: #a32d25;
      background: #fff;
      border: 1px solid #e2c3c0;

      &:hover:not(:disabled) {
        background: #fff4f3;
        border-color: #d69b96;
      }
    }

    .share-error {
      margin: 0.7rem 0 0;
      color: #b42318;
      font-size: 0.88rem;
    }

    .profile-url {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      align-items: center;
      gap: 1rem;
      margin-top: 1.15rem;
      padding: 0.75rem 0.75rem 0.75rem 0.9rem;
      background: #f7f8f8;
      border: 1px solid #e3e5e5;
      border-radius: 10px;

      .url-copy {
        display: flex;
        flex-direction: column;
        min-width: 0;
      }

      .url-label {
        margin-bottom: 0.16rem;
        color: #6f6f6f;
        font-size: 0.74rem;
        font-weight: 650;
        text-transform: uppercase;
        letter-spacing: 0.04em;
      }

      a {
        overflow: hidden;
        color: #245e65;
        font-size: 0.88rem;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
    }

    .links-section {
      margin-top: 1.5rem;
    }

    .links-heading {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 1rem;
      margin-bottom: 0.65rem;

      h3 {
        margin: 0;
        color: #3d3d3d;
        font-size: 0.95rem;
        font-weight: 680;
      }
    }

    .links-empty {
      margin: 0;
      padding: 1rem;
      color: #6f6f6f;
      font-size: 0.88rem;
      text-align: center;
      background: #fafafa;
      border: 1px dashed #d8d8d8;
      border-radius: 10px;
    }

    .link-editor {
      display: grid;
      grid-template-columns: minmax(150px, 0.8fr) minmax(220px, 1.5fr) auto auto;
      align-items: end;
      gap: 0.75rem;
      margin-top: 0.75rem;
      padding: 0.9rem;
      background: #f8f9f9;
      border: 1px solid #e3e5e5;
      border-radius: 10px;

      .field {
        display: flex;
        flex-direction: column;
        gap: 0.35rem;
        min-width: 0;
      }

      label {
        color: #555;
        font-size: 0.76rem;
        font-weight: 650;
      }

      select,
      input {
        width: 100%;
        min-width: 0;
      }

      &.with-label {
        grid-template-columns: minmax(130px, 0.7fr) minmax(130px, 0.7fr) minmax(200px, 1.3fr) auto auto;
      }
    }

    .profile-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 1rem;
      margin-top: 1.5rem;
      padding-top: 1.15rem;
      border-top: 1px solid #ededed;
    }

    .visibility-controls {
      display: flex;
      flex-direction: column;
      gap: 0.9rem;
    }

    .visibility-control {
      display: flex;
      align-items: center;
      gap: 0.75rem;
      margin: 0;
      cursor: pointer;

      .visibility-copy {
        display: flex;
        flex-direction: column;
      }

      .visibility-title {
        color: #333;
        font-size: 0.88rem;
        font-weight: 650;
      }

      .visibility-detail {
        margin-top: 0.08rem;
        color: #6f6f6f;
        font-size: 0.78rem;
      }

      input {
        position: relative;
        flex: 0 0 auto;
        width: 42px;
        height: 24px;
        margin: 0;
        appearance: none;
        background: #c9cecc;
        border-radius: 999px;
        cursor: pointer;
        transition: background 0.2s;

        &::before {
          position: absolute;
          top: 3px;
          left: 3px;
          width: 18px;
          height: 18px;
          content: '';
          background: #fff;
          border-radius: 50%;
          box-shadow: 0 1px 3px rgba(0, 0, 0, 0.22);
          transition: transform 0.2s;
        }

        &:checked {
          background: #2e7d55;
        }

        &:checked::before {
          transform: translateX(18px);
        }

        &:focus-visible {
          outline: 3px solid rgba(31, 111, 120, 0.28);
          outline-offset: 2px;
        }

        &:disabled {
          cursor: default;
          opacity: 0.5;
        }
      }

      &:has(input:disabled) {
        cursor: default;
      }
    }
  }

  .books-by-year {
    background: white;
    padding: 2rem;
    border-radius: 5px;
    box-shadow: 0 4px 8px 0 rgba(0, 0, 0, 0.2), 0 6px 20px 0 rgba(0, 0, 0, 0.19);

    h2 {
      font-size: 1.5rem;
      color: #333;
      margin: 0 0 1.5rem 0;
    }

    .table-scroll {
      overflow-x: auto;
    }

    table {
      width: 100%;
      min-width: 640px;
      border-collapse: collapse;

      th, td {
        padding: 0.75rem;
        text-align: left;
        border-bottom: 1px solid #e0e0e0;
      }

      th {
        font-size: 0.9rem;
        color: #666;
        text-transform: uppercase;
        letter-spacing: 0.5px;
        font-weight: 600;
      }

      td {
        font-size: 1.1rem;
        color: #333;
      }

      tr:last-child td {
        border-bottom: none;
      }

      tr:hover {
        background-color: #f9f9f9;
      }
    }

    .book-info {
      display: flex;
      flex-direction: column;
      gap: 0.25rem;
    }

    .book-title {
      font-style: italic;
      color: #555;
    }

    .book-pages {
      font-size: 0.9rem;
      color: #999;
    }
  }

  @media (max-width: 768px) {
    .profile-container {
      padding: 1rem;
    }

    .profile-header {
      padding: 1.5rem 1rem;

      h1 {
        font-size: 1.5rem;
      }

      .email {
        font-size: 0.9rem;
      }
    }

    .actions button,
    .actions a {
      width: 100%;
    }

    .books-by-year {
      padding: 1.25rem;
    }

    .settings {
      summary {
        padding: 1rem 1.25rem;
      }

      .settings-body {
        padding: 0 1.25rem 1.25rem;
      }
    }

    .share-card {
      .profile-form,
      .link-editor,
      .link-editor.with-label {
        grid-template-columns: 1fr;
        align-items: stretch;
      }

      .profile-form .primary-button,
      .link-editor .primary-button,
      .link-editor .quiet-button {
        width: 100%;
      }

      .profile-footer {
        align-items: flex-start;
        flex-direction: column;
      }

      .danger-button {
        width: 100%;
      }
    }

    .books-by-year table {
      th, td {
        padding: 0.5rem;
      }

      td {
        font-size: 1rem;
      }
    }
  }
</style>

{#if $user}
  <div class="profile-container">
    <div class="profile-header">
      <h1>Welcome back, {myProfile?.givenName || username}!</h1>
      <p class="email">{$user.email}</p>
    </div>

    <div class="actions">
      <button onclick={handleSignOut}>Sign Out</button>
      {#if $user.uid === ADMIN_UID}
        <a href="/admin">Admin console</a>
      {/if}
    </div>

    <details class="settings" bind:open={settingsOpen}>
      <summary>Settings</summary>
      {#if settingsMounted}
      <div class="settings-body">
        {#if $user}
          {#if $user.providerData.some((provider) => provider.providerId === 'apple.com')}
            <p role="status">Apple connected</p>
          {:else if appleButtonModule}
            {#await appleButtonModule then mod}
              {#if mod}
                <mod.default linkTo={$user.uid} />
              {/if}
            {/await}
          {/if}
        {/if}
        <div class="toggl-card share-card">
          <div class="profile-heading">
            <h2>Profile</h2>
            {#if myProfile}
              <span
                class:public={myProfile.public && !profileDiscoverable}
                class:searchable={profileDiscoverable}
                class="visibility-badge">
                {profileDiscoverable ? 'Searchable' : myProfile.public ? 'Public' : 'Private'}
              </span>
            {/if}
          </div>
          {#if myProfile}
            {#if myProfile.public}
              <p class="profile-description">
                Anyone who visits the address can see your reading totals, day-by-day activity and reading records. Book titles stay private; the address is short and can be guessed.
              </p>
            {:else}
              <p class="profile-description">
                Only you can view this profile. Turn on public access below when you are ready to share it. Turning it off again takes up to 10 minutes to reach everyone, and up to an hour for search engines.
              </p>
            {/if}
          {:else if myProfile === null}
            <p class="profile-description">
              Add your name and choose the short address for your profile. New profiles start private.
            </p>
          {/if}
          <form
            class="profile-form"
            onsubmit={(event) => {
              event.preventDefault();
              saveProfile();
            }}>
            <div class="field">
              <label for="profile-given-name">First name</label>
              <input
                id="profile-given-name"
                type="text"
                class="form-control"
                maxlength="50"
                autocomplete="given-name"
                bind:value={profileGivenName} />
            </div>
            <div class="field">
              <label for="profile-family-name">Last name</label>
              <input
                id="profile-family-name"
                type="text"
                class="form-control"
                maxlength="50"
                autocomplete="family-name"
                bind:value={profileFamilyName} />
            </div>
            <div class="field">
              <label for="profile-slug">Profile address</label>
              <input
                id="profile-slug"
                type="text"
                class="form-control"
                placeholder="your-name"
                autocomplete="off"
                bind:value={profileSlug} />
            </div>
            <button class="primary-button" type="submit" disabled={savingProfile || !profileSlug || allBooks === undefined || allSessions === undefined || authorList === undefined || readingZones === undefined || (myProfile !== null && profileDiscovery === undefined)}>
              {myProfile ? (profileSaved ? 'Saved!' : 'Save') : 'Create Profile'}
            </button>
          </form>
          {#if profileError}
            <p class="share-error">{profileError}</p>
          {/if}
          {#if myProfile}
            <div class="profile-url">
              <div class="url-copy">
                <span class="url-label">Public profile</span>
                <a href={profileUrl} target="_blank" rel="noopener">{profileUrl}</a>
              </div>
              <button class="secondary-button" type="button" onclick={copyProfileLink}>
                {linkCopied ? 'Copied' : 'Copy link'}
              </button>
            </div>

            <div class="links-section">
              <div class="links-heading">
                <h3>Links</h3>
                {#if !linkPickerOpen && (myProfile.links ?? []).length < MAX_PROFILE_LINKS}
                  <button class="secondary-button" type="button" disabled={authorList === undefined} onclick={openLinkPicker}>
                    Add link
                  </button>
                {/if}
              </div>

              {#if (myProfile.links ?? []).length > 0}
                <ProfileLinks links={myProfile.links} editable={authorList !== undefined} onremove={removeLink} />
              {:else}
                <p class="links-empty">No links added yet.</p>
              {/if}

              {#if linkPickerOpen}
                <div class:with-label={newLinkType === 'other'} class="link-editor">
                  <div class="field">
                    <label for="new-link-type">Service</label>
                    <select id="new-link-type" class="form-control" bind:value={newLinkType}>
                      <option value="" disabled>Choose a service</option>
                      {#each LINK_TYPES as linkType}
                        <option value={linkType.type}>{linkType.name}</option>
                      {/each}
                    </select>
                  </div>
                  {#if newLinkType === 'other'}
                    <div class="field">
                      <label for="new-link-label">Label</label>
                      <input
                        id="new-link-label"
                        type="text"
                        class="form-control"
                        placeholder="Blog"
                        maxlength="50"
                        bind:value={newLinkLabel} />
                    </div>
                  {/if}
                  <div class="field">
                    <label for="new-link-value">Link or handle</label>
                    <input
                      id="new-link-value"
                      type="text"
                      class="form-control"
                      placeholder={newLinkType ? 'Paste a URL or enter a handle' : 'Choose a service first'}
                      maxlength="200"
                      disabled={!newLinkType}
                      bind:value={newLinkValue} />
                  </div>
                  <button class="primary-button" type="button" onclick={addLink} disabled={linkWrite.accepted || authorList === undefined || !newLinkType || !newLinkValue.trim()}>
                    Add
                  </button>
                  <button class="quiet-button" type="button" onclick={closeLinkPicker}>Cancel</button>
                </div>
              {/if}
            </div>

            <div class="profile-footer">
              <div class="visibility-controls">
                <label class="visibility-control">
                  <input
                    type="checkbox"
                    role="switch"
                    checked={myProfile.public}
                    disabled={authorList === undefined || profileDiscovery === undefined}
                    onchange={(event) => void setProfileVisibility(event.currentTarget)} />
                  <span class="visibility-copy">
                    <span class="visibility-title">Public profile</span>
                    <span class="visibility-detail">Anyone who visits the address can view your stats. Turning this off takes up to 10 minutes to reach everyone.</span>
                  </span>
                </label>
                <label class="visibility-control">
                  <input
                    type="checkbox"
                    role="switch"
                    checked={profileDiscoverable}
                    disabled={!myProfile.public || profileDiscovery === undefined}
                    onchange={(event) => void setProfileDiscovery(event.currentTarget)} />
                  <span class="visibility-copy">
                    <span class="visibility-title">Appear in search engines</span>
                    <span class="visibility-detail">List this profile in the public sitemap and allow indexing.</span>
                  </span>
                </label>
              </div>
              <button class="danger-button" type="button" onclick={deleteProfile} disabled={savingProfile || profileDiscovery === undefined}>
                Delete profile
              </button>
            </div>
          {/if}
        </div>

        <div class="toggl-card share-card">
          <h2>Sharing</h2>
          <label class="visibility-control">
            <input
              type="checkbox"
              role="switch"
              checked={bookSharingOn}
              disabled={bookSharing === undefined || bookSharingPending}
              onchange={(event) => void setBookSharing(event.currentTarget)} />
            <span class="visibility-copy">
              <span class="visibility-title">Share what you read</span>
              <span class="visibility-detail">Other signed-in readers see your reading of each shared book on its page. You are named only if your profile is public.</span>
            </span>
          </label>
          {#if sharingError}<p class="error" role="alert">{sharingError}</p>{/if}
        </div>

        {#if userDoc && userId && timeTrackingModule}
          {#await timeTrackingModule then mod}
            {#if mod}
              <mod.default uid={userId} {userDoc} />
            {/if}
          {/await}
        {/if}
      </div>
      {/if}
    </details>

    <StatGrid>
      <StatCard label="Books Read" value={stats.finishedBooks} href="/finished"
        subtext={stats.firstFinishedAt && stats.lastFinishedAt ? formatDateRange(stats.firstFinishedAt, stats.lastFinishedAt) : 'Completed books'} />
      <StatCard label="Currently Reading" value={stats.readingBooks} subtext="In progress" href="/" />
      <StatCard label="Authors" value={authorList === undefined || allBooks === undefined ? '…' : referencedAuthors}
        subtext="Across your books" href="/authors" />
      <StatCard label="Needs an ISBN" value={allBooks === undefined ? '…' : isbnProblems}
        subtext="Missing or mistyped, so no cover or genre" href="/isbns" />
      <StatCard label="Total Time Read" value={`${stats.totalTimeReadHours} hrs`}
        subtext={`${stats.totalPagesRead.toLocaleString()} pages${stats.firstBookAddedAt ? ` since ${formatMonthYear(stats.firstBookAddedAt)}` : ' read'}`} />
      <StatCard label="Books Per Year" value={stats.booksPerYear}
        subtext={stats.firstFinishedAt ? formatDateRange(stats.firstFinishedAt, inReadingZone(new Date(), zones)) : 'Average rate'} />
      <StatCard label="Avg. Time Per Book" value={formatTime(stats.avgTimePerBook)} subtext={`Across ${stats.finishedBooks} finished books`} />
      <StatCard label="Total Books" value={stats.totalBooks}
        subtext={stats.firstBookAddedAt ? `First added ${formatMonthYear(stats.firstBookAddedAt)}` : 'In your library'} />
    </StatGrid>

    <ReadingHeatmap days={sessionDays} clock={readingClock} />
    <SuperlativesRow {momentum} {superlatives} />
    <SpeedSection sessions={readingSessions} books={analyticsBooks} {months} wordEstimates={wordEstimates.current} />
    <ClockSection sessions={readingSessions} />
    <CadenceSection {months} />
    <ProgressSection sessions={librarySessions} books={libraryBooks} timelines={elapsedTimelines} calendar={timelines} />
    <AuthorLeaderboardSection books={analyticsBooks} authors={activeSelectableAuthors} />

    {#if booksByYear.length > 0}
      <div class="books-by-year">
        <h2>Books by Year</h2>
        <div class="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Year</th>
              <th>Books</th>
              <th>Hours</th>
              <th>Pages</th>
              <th>Authors</th>
              <th>Longest Book</th>
              <th>Shortest Book</th>
            </tr>
          </thead>
          <tbody>
            {#each booksByYear as { year, count, totalTimeRead, totalPages, longestBook, shortestBook, uniqueAuthors, newAuthors }}
              <tr>
                <td>{year}</td>
                <td>{count}</td>
                <td>{Math.round(totalTimeRead / 60)}</td>
                <td>{totalPages.toLocaleString()}</td>
                <td>{uniqueAuthors} ({newAuthors} new)</td>
                <td>
                  {#if longestBook}
                    <span class="book-info">
                      <span class="book-title">{longestBook.title}</span>
                      <span class="book-pages">({longestBook.pageCount} pages)</span>
                    </span>
                  {:else}
                    -
                  {/if}
                </td>
                <td>
                  {#if shortestBook}
                    <span class="book-info">
                      <span class="book-title">{shortestBook.title}</span>
                      <span class="book-pages">({shortestBook.pageCount} pages)</span>
                    </span>
                  {:else}
                    -
                  {/if}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
        </div>
      </div>
    {/if}
  </div>
{/if}
