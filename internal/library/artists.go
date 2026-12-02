// SPDX-License-Identifier: MIT

package library

import (
	"cmp"
	"strconv"
	"strings"
)

// Artists are derived from albums rather than from individual tracks, so
// that the artist view and the album view always agree: every artist here
// has albums, and opening one shows exactly those albums.

// Artist groups the albums credited to one performer.
type Artist struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Albums  int    `json:"albums"`
	Tracks  int    `json:"tracks"`
	CoverID string `json:"coverId,omitempty"` // item whose artwork represents the artist
	// Added is when the newest file of theirs first appeared here; see Album.Added.
	Added int64 `json:"added,omitempty"`
	// Genre is what most of their releases are tagged as. A performer is not
	// one genre — but a listing that says nothing at all is worse than one
	// that says what they are mostly filed under.
	Genre string `json:"genre,omitempty"`
	// FromYear and ToYear are the span their tagged releases cover. Equal
	// when everything dated came out in one year, and both 0 when nothing is
	// dated at all.
	FromYear int   `json:"fromYear,omitempty"`
	ToYear   int   `json:"toYear,omitempty"`
	Size     int64 `json:"size"`
	Duration int64 `json:"duration,omitempty"` // total playing time, ms (0 if unknown)
	Plays    int   `json:"plays,omitempty"`    // what their releases have been played, summed
	Likes    int   `json:"likes,omitempty"`    // the net verdict on their releases
	ModTime  int64 `json:"mtime"`
	// Similarity is set only on the copies a "similar performers" answer
	// hands out: how much this performer sounds like the one asked about.
	Similarity float32 `json:"similarity,omitempty"`

	literal  literalText
	lower    string // tokenized search text
	nameEnd  int32  // where its name ends in lower, and the rest of its card (hitTier)
	cardEnd  int32
	sortName string // the name as it sorts (naturalKey)
	// Release titles and genres collected while grouping, folded into lower
	// once the grouping is done and dropped again — they are how a performer
	// is found by what they released rather than only by their own name.
	searchParts []string
	// genres counts what their releases are tagged as while the artist is
	// being built, and is dropped once the commonest is known.
	genres map[string]int
	// What the chosen cover came from: whether that release has a sleeve,
	// and when it was modified. Both are needed while the grouping runs,
	// since the choice is "the most recent release that has one".
	coverArt  bool
	coverTime int64
}

// betterCover says whether this release should represent a collection
// rather than the one already chosen: a release with a sleeve beats one
// without, and between two alike the more recent wins.
//
// A collection used to take its cover from its most recent release outright,
// so a performer whose latest record keeps no picture beside it was drawn
// with the fallback icon while a dozen of their others had one. Measured on
// one performer here: sixteen releases, twelve with a sleeve, and the four
// without were the newest.
func betterCover(a *Album, haveArt bool, haveTime int64) bool {
	if a.CoverID == "" {
		return false
	}
	if a.hasArt != haveArt {
		return a.hasArt
	}
	return a.ModTime > haveTime
}

// Artists returns every artist in the library, cached per library version.
func (l *Library) Artists() []*Artist {
	return l.artists.get(l.GroupVersion(), l.buildArtists)
}

func (l *Library) buildArtists() []*Artist { return artistsFrom(l.Albums()) }

// artistsFrom groups a set of releases. Separate from the cached build
// because a caller restricted to part of the library has a different set,
// and grouping theirs is the only honest way to answer them — the cached
// list is of everything and cannot be filtered afterwards without counting
// releases the caller cannot see.
func artistsFrom(albums []*Album) []*Artist {
	byName := map[string]*Artist{}
	// Albums are already deduplicated, so a playlist that merely restates a
	// directory is gone by now and nothing is counted twice.
	for _, a := range albums {
		// A narrator is not a performer: audiobooks have a shelf of their
		// own and are left out of the music's groupings.
		if a.Artist == "" || a.Spoken {
			continue
		}
		key := strings.ToLower(a.Artist)
		ar := byName[key]
		if ar == nil {
			ar = &Artist{ID: "r" + PathID(key), Name: a.Artist}
			byName[key] = ar
		}
		ar.Albums++
		ar.Tracks += a.Tracks
		ar.Plays += a.Plays
		ar.Likes += a.Likes
		// A performer is worth finding by what they released, not only by
		// their own name: the release titles and the genres they were tagged
		// with are the words someone actually remembers.
		ar.searchParts = append(ar.searchParts, a.Name, a.Genre)
		ar.Size += a.Size
		if a.Duration > 0 && ar.Duration >= 0 {
			ar.Duration += a.Duration
		} else {
			ar.Duration = -1 // one unmeasured album makes the total meaningless
		}
		if a.ModTime > ar.ModTime {
			ar.ModTime = a.ModTime
		}
		if a.Added > ar.Added {
			ar.Added = a.Added
		}
		// The most recent release that has a sleeve, rather than the most
		// recent of all: a performer whose latest release keeps no picture
		// was drawn with the fallback icon while a dozen of their records
		// beside it had one. A release with a sleeve always beats one
		// without, so the fallback is only reached where none of them has
		// anything to show. See Album.hasArt.
		if betterCover(a, ar.coverArt, ar.coverTime) {
			ar.CoverID, ar.coverArt, ar.coverTime = a.CoverID, a.hasArt, a.ModTime
		}
		if a.Genre != "" {
			if ar.genres == nil {
				ar.genres = map[string]int{}
			}
			ar.genres[a.Genre]++
		}
		if a.Year > 0 {
			if ar.FromYear == 0 || a.Year < ar.FromYear {
				ar.FromYear = a.Year
			}
			if a.Year > ar.ToYear {
				ar.ToYear = a.Year
			}
		}
	}

	out := make([]*Artist, 0, len(byName))
	for _, ar := range byName {
		if ar.Duration < 0 {
			ar.Duration = 0
		}
		ar.Genre, _ = mostCommon(ar.genres)
		ar.genres = nil
		// The card shows the name, the genre and the years; the releases
		// it is also found by are a page further in.
		card := []string{ar.Genre}
		if ar.FromYear > 0 {
			card = append(card, strconv.Itoa(ar.FromYear), strconv.Itoa(ar.ToYear))
		}
		ar.lower, ar.nameEnd, ar.cardEnd, ar.literal = segmentedText([]string{ar.Name}, card, ar.searchParts)
		ar.searchParts = nil // only ever needed to build the line above
		ar.sortName = naturalKey(ar.Name)
		out = append(out, ar)
	}
	byID(out, func(a *Artist) string { return a.ID })
	return out
}

// compareArtists orders two performers by one key: their own, then the
// ones every collection has.
func compareArtists(a, b *Artist, sortKey string) int {
	if sortKey == "albums" {
		return cmp.Compare(a.Albums, b.Albums)
	}
	return compareCommon(a, b, sortKey)
}

// artistsFor is the performers a caller may see: the cached grouping of
// everything, or a regrouping of the releases the caller may reach — see
// artistsFrom for why that is not a filter.
func (l *Library) artistsFor(paths PathFilter) []*Artist {
	if !paths.Restricted() {
		return l.Artists()
	}
	return artistsFrom(l.AllowedAlbums(l.Albums(), paths))
}

// performersAnswering is the performers a search finds through what they
// released: those with a release the search finds (albumsAnswering), keyed
// as the performers are grouped. Their own text — the name, the release
// titles and the genres — finds them as well; this is the half that reaches
// a song's title, so the performer of a song a search finds is found with
// it, and drilling into them from its card lists the release it is on.
//
// byRelease, where given, is filled for rankBySearch: for each performer, the
// fewest words any of those releases holds only inside longer words — in
// the release's own text, or the track that found it.
func (l *Library) performersAnswering(paths PathFilter, words []string, byRelease map[string]int) map[string]bool {
	if len(words) == 0 {
		return nil
	}
	var theirs []*Album
	for _, a := range l.AllowedAlbums(l.Albums(), paths) {
		if a.Artist != "" && !a.Spoken {
			theirs = append(theirs, a)
		}
	}
	var h *hits
	var byTrack map[*Album]int
	if byRelease != nil {
		h, byTrack = newHits(words), map[*Album]int{}
	}
	out := map[string]bool{}
	for _, a := range l.albumsAnswering(theirs, words, paths.allower(), byTrack) {
		key := strings.ToLower(a.Artist)
		out[key] = true
		if byRelease == nil {
			continue
		}
		partial, ok := byTrack[a]
		if !ok {
			partial = h.partial(a.lower)
		}
		if best, seen := byRelease[key]; !seen || partial < best {
			byRelease[key] = partial
		}
	}
	return out
}

// SearchArtists filters and sorts the artist list.
func (l *Library) SearchArtists(search, sortKey string, desc bool, paths PathFilter) []*Artist {
	all := l.artistsFor(paths)
	words := searchWords(search)
	byRelease := map[string]int{}
	theirs := l.performersAnswering(paths, words, byRelease)
	out := make([]*Artist, 0, len(all))
	through := map[*Artist]int{} // found by a release, not by their own text
	for _, a := range all {
		if matchWords(a.lower, words) {
			out = append(out, a)
		} else if key := strings.ToLower(a.Name); theirs[key] {
			out = append(out, a)
			through[a] = byRelease[key]
		}
	}
	// The length is left at zero unless every album underneath was measured,
	// so ordering by it is "known" against "not known" first, as with albums.
	orderBy(out, desc,
		func(a *Artist) bool { return knownKey(sortKey, a.Duration, a.ModTime) },
		func(a, b *Artist) int { return compareArtists(a, b, sortKey) },
		func(a *Artist) string { return a.sortName },
		func(a *Artist) string { return a.ID })
	var byArtist map[string]int
	if literal := newLiteralQuery(search); literal.exact != "" && len(out) > 1 {
		byArtist = make(map[string]int, len(out))
		for _, a := range out {
			byArtist[strings.ToLower(a.Name)] = literal.rank(a.literal)
		}
		// Only matching performers can move. An exact answer is already best;
		// do not scan their tracks, or unrelated and spoken releases.
		var albums []*Album
		for _, a := range l.AllowedAlbums(l.Albums(), paths) {
			if best, ok := byArtist[strings.ToLower(a.Artist)]; ok && best != literalExact && !a.Spoken {
				albums = append(albums, a)
			}
		}
		for a, rank := range l.albumLiteralRanks(albums, search, paths) {
			key := strings.ToLower(a.Artist)
			byArtist[key] = min(byArtist[key], rank)
		}
	}
	rankBySearch(out, search, words, func(a *Artist, q literalQuery) int {
		if rank, ok := byArtist[strings.ToLower(a.Name)]; ok {
			return rank
		}
		return q.rank(a.literal)
	}, func(a *Artist) (string, int32, int32) { return a.lower, a.nameEnd, a.cardEnd },
		func(a *Artist) (int, bool) { p, ok := through[a]; return p, ok })
	return out
}
