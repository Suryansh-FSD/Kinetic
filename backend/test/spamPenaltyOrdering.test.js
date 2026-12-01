import { describe, it, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';

import User from '../models/User.js';
import ContributionEvent from '../models/ContributionEvent.js';
import ContributionScore from '../models/ContributionScore.js';
import ContributionEvidence from '../models/ContributionEvidence.js';
import ContributionSyncState from '../models/ContributionSyncState.js';
import { calculateSpamPenalty } from '../services/kineticMechanisms.js';
import {
    calculateHistoricalReputation,
    calculateConsistencyScore,
    calculatePRScore,
    computeContributionScore,
    extractPRMetrics
} from '../services/contributionService.js';
import { toPRShape } from '../services/contributionIndex.js';

const realFetch = globalThis.fetch;

afterEach(() => {
    globalThis.fetch = realFetch;
    mock.restoreAll();
});

function jsonResponse(body, status = 200) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' }
    });
}

function makeQuery(data) {
    const chain = {
        select: () => chain,
        sort: () => chain,
        lean: async () => data
    };
    return chain;
}

describe('calculateSpamPenalty timestamp ordering', () => {
    it('returns the same penalty regardless of timestamp order', () => {
        const jan = '2026-01-01T10:00:00Z';
        const jun = '2026-06-01T10:00:00Z';

        assert.equal(calculateSpamPenalty([jan, jun]), 0.9091);
        assert.equal(calculateSpamPenalty([jun, jan]), 0.9091);
        assert.equal(calculateSpamPenalty([jun, '2026-03-01T10:00:00Z', jan]), 0.8333);
    });

    it('detects bursts between the two newest entries when input is unsorted', () => {
        const t1 = '2026-01-01T10:00:00Z';
        const t2 = '2026-06-01T10:00:00Z';
        const t3 = '2026-06-01T10:03:00Z';

        assert.equal(calculateSpamPenalty([t3, t1, t2]), 0.6667);
    });

    it('handles null and invalid timestamps without throwing or returning NaN', () => {
        assert.equal(calculateSpamPenalty(null), 1.0);
        assert.equal(calculateSpamPenalty(['not-a-date', '2026-01-01T10:00:00Z']), 1.0);
    });
});

describe('computeContributionScore with newest-first events', () => {
    const REPO = 'org/repo';
    const WEIGHTS = { impact: 0.2, complexity: 0.2, quality: 0.2, review: 0.2, priority: 0.2 };

    function makeEvent(prNumber, isoTime) {
        return {
            type: 'pr_merge',
            repo: REPO,
            repoKey: REPO,
            prNumber,
            author: 'alice',
            authorKey: 'alice',
            title: `PR ${prNumber}`,
            url: `https://github.com/${REPO}/pull/${prNumber}`,
            createdAt: new Date(isoTime),
            mergedAt: new Date(isoTime),
            mergedBy: { login: 'maintainer', id: 1 },
            headSha: `head${prNumber}`,
            mergeCommitSha: `merge${prNumber}`,
            detailsFetchedAt: new Date(isoTime),
            reviewsFetchedAt: new Date(isoTime),
            proofOfBuild: { status: 'verified', runId: prNumber, sha: `head${prNumber}`, kind: 'head', checkedAt: new Date(isoTime) },
            stats: {
                additions: 200,
                deletions: 50,
                changedFiles: 6,
                commits: 3,
                comments: 1,
                reviewComments: 2,
                merged: true,
                labels: []
            }
        };
    }

    it('avoids false burst penalties on spaced PRs and writes evidence without bountyPool', async () => {
        const older = makeEvent(1, '2026-01-01T10:00:00Z');
        const newer = makeEvent(2, '2026-06-01T10:00:00Z');

        mock.method(User, 'findOne', async () => null);
        mock.method(User, 'find', async () => [{ repositories: [{ name: REPO, weights: WEIGHTS }] }]);
        mock.method(ContributionSyncState, 'find', () => makeQuery([]));
        mock.method(ContributionSyncState, 'updateOne', async () => ({}));
        mock.method(ContributionEvent, 'find', () => makeQuery([newer, older]));
        mock.method(ContributionScore, 'findOne', () => makeQuery(null));
        mock.method(ContributionScore, 'findOneAndUpdate', async () => ({}));
        mock.method(ContributionEvidence, 'findOne', async () => null);
        const evidenceCreates = mock.method(ContributionEvidence, 'create', async (doc) => ({ _id: 'ev-1', ...doc }));
        globalThis.fetch = async () => jsonResponse({ total_count: 0, items: [] });

        const result = await computeContributionScore('alice', 'token', {
            evidence: { checkVisibility: async () => false, logger: { warn() {}, error() {}, log() {} } }
        });

        const metrics = [newer, older].map(e => extractPRMetrics(toPRShape(e)));
        const { reputation } = calculateHistoricalReputation({
            acceptedPRs: 2,
            avgReviewScore: (metrics[0].review + metrics[1].review) / 2,
            historicalImpact: metrics[0].impact + metrics[1].impact,
            consistency: calculateConsistencyScore([newer, older].map(toPRShape))
        });

        const expectedNewer = Math.round(
            calculatePRScore(metrics[0], WEIGHTS, { reputation, timestamps: ['2026-06-01T10:00:00Z'] }).score * 20 * 10
        ) / 10;
        const expectedOlder = Math.round(
            calculatePRScore(metrics[1], WEIGHTS, { reputation, timestamps: ['2026-06-01T10:00:00Z', '2026-01-01T10:00:00Z'] }).score * 20 * 10
        ) / 10;

        assert.equal(result.prs.find(p => p.id === 2).score, expectedNewer);
        assert.equal(result.prs.find(p => p.id === 1).score, expectedOlder);
        assert.equal(evidenceCreates.mock.callCount(), 2);
    });
});
