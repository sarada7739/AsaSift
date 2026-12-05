import type { Site } from '../types'

export const sites: Site[] = [
  { id: 'devclass', name: 'DevClass', enabled: true, hosts: ['www.devclass.com'], listing: 'https://www.devclass.com/', path: '^/20', cards: 'article, .story', links: 'a[href]', terms: 'https://www.devclass.com/tc' },
  { id: 'infoq', name: 'InfoQ', enabled: true, hosts: ['www.infoq.com'], listing: 'https://www.infoq.com/news/', path: '^/news/20[0-9]{2}/[0-9]{2}/[^/]+/?$', cards: 'li[data-path], article', links: 'h3 a, h2 a', dates: '.card__date', body: '.article__data, .article__content, .text_info', terms: 'https://www.infoq.com/terms-and-conditions/' },
  { id: 'register', name: 'The Register', enabled: true, hosts: ['www.theregister.com'], listing: 'https://www.theregister.com/', path: '^/20', cards: 'article, .story', links: 'a[href]', terms: 'https://www.theregister.com/Profile/terms_and_conditions_of_use/' },
  { id: 'newstack', name: 'The New Stack', enabled: true, hosts: ['thenewstack.io'], listing: 'https://thenewstack.io/', path: '^/[a-z0-9-]+/?$', cards: 'a.latest-post-link-wrap', links: 'a[href]', dates: '.post-date', body: '.entry-content, .post-content, .article-content', terms: 'https://thenewstack.io/terms-of-use/' },
  { id: 'techcrunch', name: 'TechCrunch', enabled: true, provider: 'headline-rss', hosts: ['techcrunch.com'], listing: 'https://techcrunch.com/feed/', path: '^/20[0-9]{2}/[0-9]{2}/[0-9]{2}/[^/]+/?$', terms: 'https://techcrunch.com/rss-terms-of-use/' },
  { id: 'hn', name: 'Hacker News', enabled: true, provider: 'hackernews', hosts: ['news.ycombinator.com'], listing: 'https://news.ycombinator.com/', path: '^/item$', terms: 'https://github.com/HackerNews/API' },
  { id: 'dev', name: 'DEV Community', enabled: true, provider: 'forem', personalOnly: true, hosts: ['dev.to'], listing: 'https://dev.to/t/ai/latest', path: '^/[a-z0-9_-]+/[a-z0-9_-]+/?$', cards: '.crayons-story', links: '.crayons-story__title a[href]', body: '#article-body, .crayons-article__body', terms: 'https://dev.to/terms' },
  { id: 'reddit', name: 'Reddit', enabled: true, provider: 'reddit', subreddit: 'programming', hosts: ['www.reddit.com'], listing: 'https://www.reddit.com/r/programming/new/', path: '^/r/[^/]+/comments/', terms: 'https://redditinc.com/policies/data-api-terms' },
  { id: 'daily', name: 'daily.dev', enabled: true, provider: 'daily', personalOnly: true, hosts: ['daily.dev', 'app.daily.dev'], listing: 'https://app.daily.dev/', path: '^/posts/', terms: 'https://daily.dev/tos/#public-api' },
]

export const researchDomains = ['openai.com', 'anthropic.com', 'deepmind.google', 'github.blog', 'docs.github.com', 'cloud.google.com', 'aws.amazon.com', 'cloudflare.com', 'microsoft.com', 'infoq.com']

export const categories = ['生成AI・LLM', 'AI企業', '開発ツール', 'AIエージェント', 'AI駆動開発', '言語・フレームワーク', 'クラウド・インフラ', 'セキュリティ', 'ソフトウェア開発', 'オープンソース', '業界動向'] as const
export const rubric = '日々の開発効率、開発手法、運用リスク、キャリアへの影響と確かな新規性を重視。90–100 極めて重要、80–89 重要、60–79 注目、40–59 参考、0–39 優先外。宣伝や根拠の薄い観測は低くする。'
