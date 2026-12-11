package proxy

import "context"

func contextWith(ctx context.Context, r Rule) context.Context { return context.WithValue(ctx, ruleKey{}, r) }
