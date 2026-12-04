import { useMemo, useState } from 'react';
import { Building2, Check, ChevronDown } from 'lucide-react';
import type { CohoProperty } from '@workspace/api-client-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
import './property-picker.css';

const OTHER = 'Other locations';

type Props = {
  properties: CohoProperty[];
  selected: string;
  onSelect: (reference: string) => void;
  status: 'loading' | 'error' | 'not-configured' | 'ready';
  truncated: boolean;
  // False on pages that always show every property: the picker shows All properties and can't be opened.
  filters: boolean;
};

// The top bar's property picker: one searchable list, All properties first, grouped by town.
export function PropertyPicker({ properties, selected, onSelect, status, truncated, filters }: Props) {
  const [open, setOpen] = useState(false);
  const groups = useMemo(() => {
    const grouped = new Map<string, CohoProperty[]>();
    for (const property of properties) {
      if (!property.reference) continue;
      const location = property.location?.trim() || OTHER;
      grouped.set(location, [...(grouped.get(location) ?? []), property]);
    }
    return Array.from(grouped.entries())
      .map(([location, items]) => ({ location, items: items.sort((a, b) => label(a).localeCompare(label(b))) }))
      .sort((a, b) => (a.location === OTHER ? 1 : 0) - (b.location === OTHER ? 1 : 0) || a.location.localeCompare(b.location));
  }, [properties]);
  const current = selected === 'all' ? undefined : properties.find(property => property.reference === selected);
  const shown = filters && current ? label(current) : 'All properties';
  const choose = (reference: string) => { onSelect(reference); setOpen(false); };
  const notice = status === 'loading' ? 'Loading COHO properties…' : status === 'error' ? "Couldn't load COHO properties. Try again in a minute." : status === 'not-configured' ? 'COHO is not connected, so properties can’t be listed.' : '';

  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild>
      <button type="button" className="global-search pp-trigger" disabled={!filters} aria-label={`Property: ${shown}`} title={filters ? 'Choose a property' : 'This page always shows every property'} data-testid="button-property-picker">
        <Building2 size={15} /><span className="pp-current">{shown}</span>{filters && <ChevronDown size={14} />}
      </button>
    </PopoverTrigger>
    <PopoverContent align="start" className="pp-panel">
      <Command filter={matchesSearch}>
        <CommandInput placeholder="Search properties or towns…" data-testid="input-property-search" />
        <CommandList className="pp-list">
          <CommandEmpty>No properties match.</CommandEmpty>
          <CommandGroup>
            <CommandItem value="All properties" onSelect={() => choose('all')}><Check size={14} className={selected === 'all' ? '' : 'pp-hidden'} />All properties</CommandItem>
          </CommandGroup>
          {groups.map(group => <CommandGroup key={group.location} heading={group.location}>
            {group.items.map(property => <CommandItem key={property.reference} value={`${label(property)} ${property.reference} ${group.location}`} onSelect={() => choose(property.reference!)}>
              <Check size={14} className={selected === property.reference ? '' : 'pp-hidden'} />
              <span className="pp-name">{label(property)}</span>
            </CommandItem>)}
          </CommandGroup>)}
          {notice && groups.length === 0 && <div className="pp-note">{notice}</div>}
          {truncated && <div className="pp-note">Only the first {properties.length} COHO properties are listed.</div>}
        </CommandList>
      </Command>
    </PopoverContent>
  </Popover>;
}

const label = (property: CohoProperty) => property.name || property.reference || 'Unnamed property';
// Plain text match on every word typed (cmdk's default is fuzzy, so "north" also found "Tudor Lodge, Taunton Road").
const matchesSearch = (value: string, search: string) => { const text = value.toLowerCase(); return search.toLowerCase().split(/\s+/).filter(Boolean).every(word => text.includes(word)) ? 1 : 0; };
