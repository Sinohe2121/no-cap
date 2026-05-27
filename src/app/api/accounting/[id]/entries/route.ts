export const dynamic = "force-dynamic";
import { NextResponse } from 'next/server';
import { handleApiError } from '@/lib/apiError';
import prisma from '@/lib/prisma';

export async function GET(
    request: Request,
    { params }: { params: Promise<{ id: string }> }
) {
    try {
        const { id } = await params;
        const entries = await prisma.journalEntry.findMany({
            where: { periodId: id },
            orderBy: [{ entryType: 'asc' }, { createdAt: 'asc' }],
            select: {
                id: true,
                entryType: true,
                debitAccount: true,
                creditAccount: true,
                amount: true,
                description: true,
                project: {
                    select: { id: true, name: true },
                },
            },
        });

        return NextResponse.json(entries);
    } catch (error) {
        return handleApiError(error, 'Failed to load journal entries');
    }
}
